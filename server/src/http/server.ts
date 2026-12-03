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
import { withRequestContext } from './request-context.js';

export const MAX_BODY_BYTES = 256 * 1024;

export type HandlerFn = (input: unknown) => Promise<unknown>;

export interface HandlerResolver {
  resolve(apiId: string): HandlerFn | undefined;
  /** 已登记但不可用的原因（如 NEEDS_REPOSITORY），用于把 501 的 code 说清楚。 */
  unavailable?(apiId: string): string | undefined;
}

export interface PrincipalLike {
  credentialId: string;
  tenantId: string;
  sessionGroup?: string;
}

export interface ServerOptions {
  table: RouteTable;
  handlers: HandlerResolver;
  contractsDir: string;
  host?: string;
  port?: number;
  /** 测试注入用：不真正 listen。 */
  now?: () => string;
  /** 前置路由（如 /api/auth/*）：返回 true 表示已处理，不再走契约/REST 路由。 */
  beforeRoute?: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>;
  /** 业务路由鉴权：未配置 = 不鉴权（AUTH_MODE=off / 测试）。 */
  authorize?: (req: IncomingMessage) => Promise<
    { ok: true; principal: PrincipalLike } | { ok: false; status: number; code: string; message: string }
  >;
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

/**
 * 业务错误码 → HTTP 状态（M2 收口修：原词表把 23 条业务错误落成 500）。
 * 顺序敏感：具体码派生的分支必须排在泛化词之前（如 IDEMPOTENCY_KEY_MISSING 是 400 不是 409）。
 */
export function businessStatus(code?: string): number {
  if (!code) return 500;
  if (/METHOD_NOT_ALLOWED/.test(code)) return 405;
  // M4-映射 §8.5：无租户上下文 = 没凭证，语义是 401 而不是 500。
  // 触发场景很常见：连了库但忘设 AUTH_MODE=on，43 条 repo 型 handler 全 500，误判成实现崩了。
  if (/NO_REQUEST_CONTEXT|NO_TENANT/.test(code)) return 401;
  if (/UNAUTHENTICATED|UNAUTHORIZED/.test(code)) return 401;
  if (/FORBIDDEN/.test(code)) return 403;
  if (/NOT_FOUND/.test(code)) return 404;
  if (/IDEMPOTENCY_KEY_MISSING|MISSING_FIELD|MISSING_REQUIRED|REQUIRED_FIELD/.test(code)) return 400;
  if (/IDEMPOTENCY|DUPLICATE|CONFLICT|ALREADY/.test(code)) return 409;
  // schemaVersion / wireVersion 不支持 = 调用方传错，不是服务故障
  if (/UNSUPPORTED|SCHEMA_VERSION|WIRE_VERSION/.test(code)) return 400;
  if (/INVALID|VALIDATION|MALFORMED|E_INPUT|E_ARGUMENT/.test(code)) return 400;
  return 500;
}

/** 从任意形状的错误体里挖业务码（顶层 code / errorCode，或 error.code / error.errorCode）。 */
export function errorCodeOf(v: unknown): string | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.errorCode === 'string' && o.errorCode) return o.errorCode;
  if (typeof o.code === 'string' && o.code) return o.code;
  const err = o.error;
  if (typeof err === 'string' && err) return err;
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    if (typeof e.errorCode === 'string' && e.errorCode) return e.errorCode;
    if (typeof e.code === 'string' && e.code) return e.code;
  }
  return undefined;
}

/** 同上，挖 message。 */
export function errorMessageOf(v: unknown): string | undefined {
  if (!v || typeof v !== 'object') return typeof v === 'string' ? v : undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.message === 'string' && o.message) return o.message;
  const err = o.error;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    if (typeof e.message === 'string' && e.message) return e.message;
  }
  return undefined;
}

/** 把错误体压平成 M2 约定的顶层形状，保留 details/issues/field 等细节。 */
function shapeError(body: unknown, status: number, apiId: string): Record<string, unknown> {
  if (body === null || typeof body !== 'object') {
    return { code: `HTTP_${status}`, message: String(body ?? ''), apiId };
  }
  const o = body as Record<string, unknown>;
  const err = (o.error && typeof o.error === 'object' ? o.error : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {
    code: errorCodeOf(o) ?? `HTTP_${status}`,
    message: errorMessageOf(o) ?? '',
    apiId,
  };
  const details = o.details ?? err.details;
  if (details !== undefined) out.details = details;
  const issues = o.issues ?? err.issues;
  if (issues !== undefined) out.issues = issues;
  if (o.field !== undefined) out.field = o.field;
  if (o.replayed !== undefined) out.replayed = o.replayed;
  return out;
}

function describeShape(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v !== 'object') return typeof v;
  const keys = Object.keys(v as Record<string, unknown>);
  return keys.length === 0 ? 'object{}' : `object{${keys.slice(0, 4).join(',')}}`;
}

/**
 * 把 handler 抛出的异常压平成响应体。
 *
 * 为什么单独成函数：catch 里若只取 code/message，`PgRepoError` 之类带的 details
 * 会被丢掉，前端只能看到一句 message——分不清是「版本冲突（附 expected/actual）」
 * 还是「真的炸了」。这里保留 details/issues/field。
 */
export function errorResponseOf(e: unknown, apiId: string): Record<string, unknown> {
  const err = (e ?? {}) as {
    code?: unknown; message?: unknown; details?: unknown; issues?: unknown; field?: unknown;
  };
  const out: Record<string, unknown> = {
    code: typeof err.code === 'string' && err.code.length > 0 ? err.code : 'INTERNAL_ERROR',
    message: typeof err.message === 'string' && err.message.length > 0 ? err.message : 'unhandled error',
    apiId,
  };
  if (err.details !== undefined) out.details = err.details;
  if (err.issues !== undefined) out.issues = err.issues;
  if (err.field !== undefined) out.field = err.field;
  return out;
}

export interface NormalizedResponse {
  status: number;
  body: unknown;
}

/**
 * 统一解包 handler 返回（M2 收口新增）。返回 null 表示「不是结果」——
 * 这类返回值必须被 HTTP 层显性拒绝，不允许当 201 返回。
 *
 * 支持的形状（全部来自 139 handler 实测）：
 *   ① { status:number, body }                      HTTP 信封（无 ok）
 *   ② { ok:true, value|body|result }               成功
 *   ③ { ok:false, status|httpStatus, body }        失败带信封
 *   ④ { ok:false, error:{code,message} }           失败带错误对象
 *   ⑤ { ok:false, code, message, field? }          失败扁平
 *   ✗ { service|repo|deps|repository } / {}        工厂装配泄漏 → null
 */
export function normalizeResult(
  r: unknown, kind: 'command' | 'query', apiId: string,
): NormalizedResponse | null {
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return null;
  const o = r as Record<string, unknown>;
  const okStatus = kind === 'query' ? 200 : 201;

  // ① HTTP 信封：有数值 status 且带 body，且没有 ok 字段
  if (!('ok' in o) && typeof o.status === 'number' && 'body' in o) {
    return { status: o.status, body: o.status < 400 ? o.body : shapeError(o.body, o.status, apiId) };
  }

  // ② Result 联合
  if ('ok' in o) {
    const httpStatus = typeof o.status === 'number'
      ? o.status
      : (typeof o.httpStatus === 'number' ? o.httpStatus : undefined);

    if (o.ok === true) {
      const payload = 'value' in o ? o.value : ('body' in o ? o.body : (o.result ?? {}));
      return { status: httpStatus ?? okStatus, body: payload };
    }

    // ③ 失败但带信封 body（内层还有真状态码）
    if (httpStatus !== undefined && 'body' in o) {
      return { status: httpStatus, body: shapeError(o.body, httpStatus, apiId) };
    }

    // ④/⑤ 失败：错误对象或扁平码
    const code = errorCodeOf(o) ?? 'HANDLER_ERROR';
    const status = httpStatus ?? businessStatus(code);
    return { status, body: shapeError('body' in o ? o.body : (o.error ?? o), status, apiId) };
  }

  // ⑥ 业务直返对象（M3 接线 2026-11-29）：handler 返回业务 response 本身，
  //    形如 {status:'completed'|'ok', receipt, result}（rule.credit 等真实形态），
  //    既不是 ok-result 也不是 http-envelope。判据从严（防工厂泄漏放行）：
  //      · status 必须是**字符串**（数字 status 属 http-envelope，已在 ① 处理）
  //      · 且必须带 receipt / result / data 之一（业务响应特征字段）
  //    工厂泄漏的形态是函数（上面 typeof 已挡）；对象泄漏通常无这些业务字段。
  if (typeof o.status === 'string'
      && ('receipt' in o || 'result' in o || 'data' in o)) {
    return { status: okStatus, body: o };
  }

  return null;
}

/** `/api/tnet/<path>` 或 `/api/<path>` → 域内相对路径（page 层用）。 */
function pagePathOf(rawPath: string): string {
  return rawPath.split('?')[0].replace(/^\/api\/tnet\//, '').replace(/^\/api\//, '');
}

/** 按注册键模式（含 `{}`）从实际路径取参数，序号键 `0..n` + 语义键 `id`（单参数时）。 */
function pageParamsOf(pattern: string, actual: string): Record<string, string> {
  const patSegs = pattern.split('/');
  const actSegs = actual.split('/');
  if (patSegs.length !== actSegs.length) return {};
  const out: Record<string, string> = {};
  patSegs.forEach((seg, i) => {
    if (seg !== '{}') return;
    out[String(Object.keys(out).length)] = decodeURIComponent(actSegs[i] ?? '');
  });
  if (Object.keys(out).length === 1) out.id = out['0'];
  return out;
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

    // ── 前置路由：鉴权端点（不进契约路由表）────────────────────
    if (opts.beforeRoute) {
      const handled = await opts.beforeRoute(req, res, rawPath.split('?')[0]);
      if (handled) return;
    }

    const m = match(opts.table, rawPath, req.method);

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

    // ── 业务路由鉴权（未配置则跳过，见 AUTH_MODE）────────────────
    if (opts.authorize) {
      const a = await opts.authorize(req);
      if (!a.ok) {
        record(res, route.apiId, a.status, { code: a.code, message: a.message }, startedAt, req);
        return;
      }
      (req as IncomingMessage & { principal?: PrincipalLike }).principal = a.principal;
    }

    // ── body 防御 ────────────────────────────────────────────────
    let body: unknown = undefined;
    if (route.method === 'GET') {
      // 客户端误给 GET 带 body 时必须消费掉，否则 keep-alive 连接复用会串包
      req.resume();
    }
    // page 层允许 PUT/PATCH（`PUT /api/tnet/admin/task-routes/<id>` 这类前端真实写法），
    // 契约层仍只有 GET/POST —— 这里按"非 GET 即可能有 body"统一处理。
    if (route.method !== 'GET') {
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
      const why = opts.handlers.unavailable?.(route.apiId);
      const isRepo = why === 'NEEDS_REPOSITORY';
      record(res, route.apiId, 501, {
        code: why ?? 'NOT_IMPLEMENTED',
        message: isRepo
          ? 'handler requires an injected repository; M2 has no persistent store (deferred to M3)'
          : 'contract exists; handler not implemented',
        apiId: route.apiId,
      }, startedAt, req);
      return;
    }

    // ── 基础检查（不跑 schema 校验）────────────────────────────
    // 实测教训（2026-11-29）：schema 预校验与 handler 内联校验是**两套实现**，
    // delivery.notice 的 REQUEST_KEYS 白名单与 schema 定义不一致 → 合法请求被
    // HTTP 层 400 误杀。校验权归 handler（它按 schema 实现且是权威），
    // HTTP 层只判「POST body 必须是 JSON 对象」这一条。
    if (route.method !== 'GET' && (body === null || typeof body !== 'object' || Array.isArray(body))) {
      record(res, route.apiId, 400, {
        code: 'INVALID_BODY', message: 'body must be a JSON object', apiId: route.apiId,
      }, startedAt, req);
      return;
    }

    // ── 调 handler ───────────────────────────────────────────────
    // M3 接线地基：鉴权后的 principal 铺进 ALS，handler 内的 store 可用
    // currentTenantId() 取租户（来自会话、不取 body）。无鉴权模式（AUTH_MODE=off/
    // 测试）principal 缺失，直接调用，保持 M2 既有行为不变。
    try {
      // page 聚合层（M4-2）需要同时拿到 query、body 与**路径参数**：
      // `GET /api/tnet/conversations/<id>/messages` 这类端点没有路径参数就无从查询。
      // 参数从「注册键（可能是 `{}` 模式）」与实际路径对位得出，不靠 handler 自己截字符串。
      const handlerInput: unknown = route.apiId.startsWith('page:')
        ? {
            query: Object.fromEntries(new URL(rawPath, 'http://127.0.0.1').searchParams),
            body,
            path: pagePathOf(rawPath),
            params: pageParamsOf(route.apiId.replace(/^page:[A-Z]+\s/, ''), pagePathOf(rawPath)),
          }
        : body;
      const invoke = () => handler(handlerInput);
      const principal = (req as IncomingMessage & { principal?: PrincipalLike }).principal;
      const result = principal ? await withRequestContext(principal, invoke) : await invoke();

      // page 聚合层（M4-2）**不套包络**：它对前端承诺的是原生形状（`{items,total}` /
      // `{docId,status,...}`），套 `normalizeResult` 会被判成"工厂装配泄漏"。
      // 这是显式设计：page 层形状由 page 模块自证，cmd 层才用 receipt/result 包络。
      if (route.apiId.startsWith('page:')) {
        record(res, route.apiId, 200, result, startedAt, req, body);
        return;
      }

      const norm = normalizeResult(result, route.kind, route.apiId);
      if (!norm) {
        // 非结果形状（工厂装配对象 {service|repo|deps|repository}、空实例 {}）——
        // 绝不当 201 返回：那会让前端以为写成功而数据没落（M2 收口实测 8 条）。
        record(res, route.apiId, 500, {
          code: 'HANDLER_SHAPE_INVALID',
          message: `handler returned a non-result object (factory assembly leaked): ${describeShape(result)}`,
          apiId: route.apiId,
        }, startedAt, req);
        return;
      }
      record(res, route.apiId, norm.status, norm.body, startedAt, req, body);
    } catch (e) {
      // 自审用：把真实栈打出来（生产可降级为日志级别控制）
      if (process.env.M2_DEBUG === '1') console.error('[handler-throw]', (e as Error).stack);
      if (route.apiId.startsWith('page:')) {
        const pe = e as { code?: string; status?: number; message?: string };
        const status = typeof pe.status === 'number' ? pe.status : 500;
        record(res, route.apiId, status, {
          code: pe.code ?? 'PAGE_ERROR', message: pe.message ?? 'page handler failed', apiId: route.apiId,
        }, startedAt, req);
        return;
      }
      const body = errorResponseOf(e, route.apiId);
      record(res, route.apiId, statusForCode(body['code'] as string | undefined) || 500, body, startedAt, req);
    }
  }

  /** 业务错误码 → HTTP 状态。表驱动 + 顺序敏感（先具体后泛化）。 */
  function statusForCode(code?: string): number {
    return businessStatus(code);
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
