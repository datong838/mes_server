/**
 * server.ts —— M2 步 2：node:http 零依赖 HTTP 层。
 *
 * 四防御（评审必炸 2，全部显式写死，不靠默认值）：
 *   1. body 上限 256KB → 413（node:http 原生无限制，一个 10GB POST 能吃穿内存）
 *   2. content-type 非 JSON → 415（原生不校验）
 *   3. requestTimeout 15s / headersTimeout 10s / keepAlive 5s（防 slowloris）
 *   4. 只绑 127.0.0.1（M2 无鉴权，绑 0.0.0.0 = 把写接口开到局域网）
 *
 * 四态错误模型（M2 v5）：
 *   501 NOT_IMPLEMENTED  契约有、handler 未实现
 *   404 NO_CONTRACT      契约没有（前端第三套方言孤儿）
 *   404 NOT_MAPPED_REST  域在契约、REST 语义映射待 M4
 *   404 NOT_FOUND        路径本身不存在
 *
 * 回执：core/receipt 纯函数造回执 → **内存账本**（cloud 独立仓库无链可落，
 * 显式降级；M3 接库时升级持久回执）。每请求一条，含 4xx/5xx。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hashPayload, createReceipt, completeReceipt, failReceipt, type Receipt } from '../core/receipt.js';
import { match, type RouteTable } from './router.js';

export const MAX_BODY_BYTES = 256 * 1024;

export type HandlerFn = (input: unknown) => Promise<unknown>;

export interface HandlerResolver {
  resolve(apiId: string): HandlerFn | undefined;
}

export interface ServerOptions {
  table: RouteTable;
  handlers: HandlerResolver;
  contractsDir: string;
  host?: string;
  port?: number;
  /** 测试注入用：不真正 listen。 */
  now?: () => string;
}

export interface ReceiptLedger {
  entries: Receipt[];
  /** 上限（自审：无上限长跑会吃内存；M2 内存语义下保留最近 N 条足够对账）。 */
  limit: number;
  dropped: number;
}

export interface ApiServer {
  server: Server;
  ledger: ReceiptLedger;
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
}

interface ErrorBody {
  code: string;
  message: string;
  apiId?: string;
  issues?: unknown;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** 读 body，超过上限立即 413 并断开（不缓存全部内容）。 */
function readBody(req: IncomingMessage, limit: number): Promise<{ ok: true; text: string } | { ok: false; reason: 'too-large' | 'bad-encoding' }> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        resolve({ ok: false, reason: 'too-large' });
        req.resume(); // 丢弃剩余，让连接自然结束
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, reason: 'bad-encoding' });
      }
    });
  });
}

function isJsonContentType(req: IncomingMessage): boolean {
  const ct = req.headers['content-type'];
  if (typeof ct !== 'string') return false;
  return ct.toLowerCase().split(';')[0].trim() === 'application/json';
}

/** 幂等键：body 字段优先（后端既定契约 input.idempotencyKey），header 兜底（前端习惯）。 */
function idempotencyKeyOf(body: unknown, req: IncomingMessage): string {
  if (body !== null && typeof body === 'object' && 'idempotencyKey' in body) {
    const v = (body as Record<string, unknown>)['idempotencyKey'];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  const h = req.headers['idempotency-key'];
  if (typeof h === 'string' && h.length > 0) return h;
  return `auto-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createApiServer(opts: ServerOptions): ApiServer {
  const host = opts.host ?? '127.0.0.1';
  const ledger: ReceiptLedger = { entries: [], limit: 10_000, dropped: 0 };
  const now = opts.now ?? (() => new Date().toISOString());

  const server = createServer((req, res) => {
    void handle(req, res);
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = now();
    const rawPath = req.url ?? '/';
    const m = match(opts.table, rawPath);

    // ── 四态错误（无需读 body 的分支先判，尽早返回） ──────────────
    if (m.type === 'unknown') {
      record(res, 'unknown', 404, { code: 'NOT_FOUND', message: `no route: ${rawPath.split('?')[0]}` }, startedAt, req);
      return;
    }
    if (m.type === 'rest') {
      const e = m.rest!;
      const code = e.status === 'NO_CONTRACT' ? 'NO_CONTRACT' : 'NOT_MAPPED_REST';
      const msg = e.status === 'NO_CONTRACT'
        ? 'this REST path exists in no contract domain (front-end ad-hoc dialect)'
        : 'contract domain exists; REST path mapping is deferred to M4';
      record(res, `rest:${e.tnetPath}`, 404, { code, message: msg }, startedAt, req);
      return;
    }

    const route = m.route!;
    // method 分发（评审必炸 3）：query→GET、command→POST
    if (req.method !== route.method) {
      record(res, route.apiId, 405, {
        code: 'METHOD_NOT_ALLOWED',
        message: `${route.apiId} expects ${route.method}`,
      }, startedAt, req);
      return;
    }

    // ── body 防御 ────────────────────────────────────────────────
    let body: unknown = undefined;
    if (route.method === 'POST') {
      if (!isJsonContentType(req)) {
        req.resume();
        record(res, route.apiId, 415, { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'content-type must be application/json' }, startedAt, req);
        return;
      }
      const read = await readBody(req, MAX_BODY_BYTES);
      if (!read.ok) {
        const status = read.reason === 'too-large' ? 413 : 400;
        const code = read.reason === 'too-large' ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST';
        record(res, route.apiId, status, { code, message: read.reason }, startedAt, req);
        return;
      }
      try {
        body = read.text.length === 0 ? {} : JSON.parse(read.text);
      } catch {
        record(res, route.apiId, 400, { code: 'INVALID_JSON', message: 'body is not valid JSON' }, startedAt, req);
        return;
      }
    }

    // ── handler 存在性：501 ──────────────────────────────────────
    const handler = opts.handlers.resolve(route.apiId);
    if (!handler) {
      record(res, route.apiId, 501, { code: 'NOT_IMPLEMENTED', message: 'contract exists; handler not implemented', apiId: route.apiId }, startedAt, req);
      return;
    }

    // ── 基础检查（不跑 schema 校验）────────────────────────────
    // 实测教训（2026-11-29）：schema 预校验与 handler 内联校验是**两套实现**，
    // delivery.notice 的 REQUEST_KEYS 白名单与 schema 定义不一致 → 合法请求被
    // HTTP 层 400 误杀。校验权归 handler（它按 schema 实现且是权威），
    // HTTP 层只判「POST body 必须是 JSON 对象」这一条。
    if (route.method === 'POST' && (body === null || typeof body !== 'object' || Array.isArray(body))) {
      record(res, route.apiId, 400, {
        code: 'INVALID_BODY', message: 'body must be a JSON object', apiId: route.apiId,
      }, startedAt, req);
      return;
    }

    // ── 调 handler ───────────────────────────────────────────────
    try {
      const result = await handler(body);
      // 统一解开 Result 形状：{ok:true,value} / {ok:false,error}
      const r = result as { ok?: boolean; value?: unknown; error?: unknown };
      if (r !== null && typeof r === 'object' && 'ok' in r) {
        if (r.ok) {
          record(res, route.apiId, route.kind === 'query' ? 200 : 201, r.value ?? {}, startedAt, req, body);
          return;
        }
        const err = r.error as { code?: string; message?: string } | undefined;
        const status = statusForCode(err?.code);
        record(res, route.apiId, status, {
          code: err?.code ?? 'HANDLER_ERROR',
          message: err?.message ?? 'handler returned error',
          apiId: route.apiId,
        }, startedAt, req);
        return;
      }
      // 非 Result 形状（如 {ok,result} 之外的自定义返回）→ 原样 200
      record(res, route.apiId, route.kind === 'query' ? 200 : 201, result, startedAt, req, body);
    } catch (e) {
      // 自审用：把真实栈打出来（生产可降级为日志级别控制）
      if (process.env.M2_DEBUG === '1') console.error('[handler-throw]', (e as Error).stack);
      const err = e as { code?: string; message?: string };
      record(res, route.apiId, statusForCode(err?.code) || 500, {
        code: err?.code ?? 'INTERNAL_ERROR',
        message: err?.message ?? 'unhandled error',
        apiId: route.apiId,
      }, startedAt, req);
    }
  }

  /** 业务错误码 → HTTP 状态（409 语义细分由 code 决定，见 v5 风险4）。 */
  function statusForCode(code?: string): number {
    if (!code) return 500;
    if (code.includes('NOT_FOUND')) return 404;
    if (code.includes('IDEMPOTENCY') || code.includes('DUPLICATE') || code.includes('CONFLICT') || code.includes('ALREADY')) return 409;
    if (code.includes('INVALID') || code.includes('VALIDATION') || code.includes('MISSING_FIELD')) return 400;
    if (code.includes('FORBIDDEN')) return 403;
    if (code.includes('UNAUTHORIZED')) return 401;
    return 500;
  }

  function record(
    res: ServerResponse, apiId: string, status: number, body: ErrorBody | unknown,
    startedAt: string, req: IncomingMessage, requestBody?: unknown,
  ): void {
    // 回执：成功 → completed；失败 → failed。幂等键 body 优先、header 兜底。
    const idem = idempotencyKeyOf(requestBody, req);
    const base = createReceipt({
      apiId,
      idempotencyKey: idem,
      requestHash: hashPayload(requestBody ?? null),
      now: startedAt,
    });
    const receipt = status < 400
      ? completeReceipt(base, body as never, now())
      : failReceipt(base, { code: (body as ErrorBody).code ?? `HTTP_${status}`, message: (body as ErrorBody).message ?? '' }, now());
    ledger.entries.push(receipt);
    if (ledger.entries.length > ledger.limit) {
      const drop = ledger.entries.length - ledger.limit;
      ledger.entries.splice(0, drop);
      ledger.dropped += drop;
    }
    sendJson(res, status, body);
  }

  return {
    server,
    ledger,
    listen(port?: number): Promise<number> {
      const p = port ?? opts.port ?? 0;
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(p, host, () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : p);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
