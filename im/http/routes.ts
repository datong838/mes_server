/**
 * cloud/im/http/routes.ts —— IM 服务端 HTTP 入口（独立前缀 /api/im/*）。
 *
 * 为什么不进 594 契约表：契约表是冻结的、由设计库机械生成，且起服自检按条数断言；
 * 硬塞新 api 会让「契约 594 / 可路由 123」这些数字失真。参照 auth 的做法，
 * 用独立前缀挂 beforeRoute（见 cloud/server/src/index.ts），响应仍走统一判别式结构。
 *
 * 端点：
 *   GET  /api/im/health          —— 配置自检（只报有没有，不回密钥）
 *   POST /api/im/usersig         —— 签发 UserSig（服务端持有 SecretKey）
 *   POST /api/im/send            —— 发送消息（模板渲染 + 一岗一号 + 幂等）
 *   POST /api/im/scan            —— 存档事后扫描（需要存档源接线，未接时 501）
 *   GET  /api/im/archive/status  —— 存档链路状态（未接时 wired=false）
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateUserSig, UserSigError } from '../auth/usersig.js';
import { handleSendMessage, type SendDeps, type UserSigService } from '../send/api.js';
import { runScan, ScanError, type MessageSource } from '../filter/scan.js';

export const IM_PREFIX = '/api/im/';

const MAX_BODY_BYTES = 256 * 1024;

export interface ImRoutesOptions {
  /** 存档源（接线后注入）；缺省时 /scan 与 /archive/status 返回未接线。 */
  archiveSource?: MessageSource;
  /** 测试用时钟 */
  now?: () => Date;
}

interface HandlerResponse {
  ok: boolean;
  data?: unknown;
  code?: string;
  message?: string;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { ok: false, code, message });
}

function readJson(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        req.resume();
        resolve({ ok: false, reason: 'body too large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim().length === 0) {
        resolve({ ok: true, value: {} });
        return;
      }
      try {
        resolve({ ok: true, value: JSON.parse(text) as unknown });
      } catch {
        resolve({ ok: false, reason: 'body is not valid JSON' });
      }
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, reason: 'request stream error' });
      }
    });
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/* ------------------------------ 账号清单 ------------------------------ */

interface AccountRow {
  agentId: string;
  frozen: boolean;
}

let cachedAccounts: AccountRow[] | undefined;

function loadAccounts(): AccountRow[] {
  if (cachedAccounts !== undefined) return cachedAccounts;
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents', 'accounts.json');
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { accounts?: unknown };
    const list = Array.isArray(raw.accounts) ? raw.accounts : [];
    cachedAccounts = list
      .filter(isRecord)
      .filter((a) => typeof a.identifier === 'string' && a.identifier.length > 0)
      .map((a) => ({ agentId: a.identifier as string, frozen: a.status !== 'enabled' }));
  } catch {
    cachedAccounts = [];
  }
  return cachedAccounts;
}

/* ------------------------------ 依赖装配 ------------------------------ */

let idSeq = 0;

function buildSendDeps(now: () => Date): SendDeps {
  const userSig: UserSigService = {
    sign(uid: string, ttl: number): string {
      return generateUserSig({ identifier: uid, expireSeconds: ttl }).userSig;
    },
    revoke(): void {
      // UserSig 为短 TTL，服务端不落存储；吊销由 TTL 与腾讯云侧控制。
    },
  };
  return {
    accounts: loadAccounts(),
    userSig,
    newId: (): string => {
      idSeq += 1;
      return `msg_${Date.now().toString(36)}_${idSeq.toString(36).padStart(4, '0')}`;
    },
    now,
  };
}

/* -------------------------------- 路由 -------------------------------- */

export interface ImRoutes {
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean>;
}

export function createImRoutes(options: ImRoutesOptions = {}): ImRoutes {
  const clock = options.now ?? (() => new Date());

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (!path.startsWith(IM_PREFIX)) return false;
    const route = path.slice(IM_PREFIX.length).replace(/\/+$/, '');
    const method = (req.method ?? 'GET').toUpperCase();

    // GET /api/im/health
    if (route === 'health' && method === 'GET') {
      const sdkRaw = process.env.IM_SDKAPPID;
      const sdkAppId = sdkRaw !== undefined && Number.isInteger(Number(sdkRaw)) ? Number(sdkRaw) : null;
      const secret = process.env.IM_SECRETKEY ?? '';
      send(res, 200, {
        ok: true,
        data: {
          sdkAppId,
          secretConfigured: secret.length > 0 && !secret.startsWith('replace_with_'),
          adminIdentifier: process.env.IM_ADMIN_IDENTIFIER ?? 'administrator',
          agents: loadAccounts().length,
          archiveWired: options.archiveSource !== undefined,
        },
      });
      return true;
    }

    // POST /api/im/usersig
    if (route === 'usersig' && method === 'POST') {
      const body = await readJson(req);
      if (!body.ok) {
        fail(res, 400, 'INVALID_ARGUMENT', body.reason);
        return true;
      }
      if (!isRecord(body.value)) {
        fail(res, 400, 'INVALID_ARGUMENT', 'body must be an object');
        return true;
      }
      const identifier = body.value.identifier;
      if (typeof identifier !== 'string' || identifier.trim().length === 0) {
        fail(res, 400, 'INVALID_ARGUMENT', 'identifier 必须为非空字符串');
        return true;
      }
      const expireRaw = body.value.expireSeconds;
      if (expireRaw !== undefined && (typeof expireRaw !== 'number' || !Number.isInteger(expireRaw))) {
        fail(res, 400, 'INVALID_ARGUMENT', 'expireSeconds 必须是整数');
        return true;
      }
      try {
        const issued = generateUserSig({
          identifier: identifier.trim(),
          ...(expireRaw !== undefined ? { expireSeconds: expireRaw } : {}),
        });
        send(res, 200, { ok: true, data: issued });
      } catch (error) {
        if (error instanceof UserSigError) {
          fail(res, error.code === 'INVALID_SECRET' ? 500 : 400, error.code, error.message);
        } else {
          fail(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
        }
      }
      return true;
    }

    // POST /api/im/send
    if (route === 'send' && method === 'POST') {
      const body = await readJson(req);
      if (!body.ok) {
        fail(res, 400, 'INVALID_ARGUMENT', body.reason);
        return true;
      }
      const result = await handleSendMessage(buildSendDeps(clock), body.value);
      if (result.ok) {
        send(res, 200, { ok: true, data: result.data });
        return true;
      }
      const status =
        result.error.code === 'UNKNOWN_AGENT'
          ? 404
          : result.error.code === 'FROM_FROZEN'
            ? 403
            : result.error.code === 'USERSIG_FAILED'
              ? 500
              : 400;
      fail(res, status, result.error.code, result.error.message);
      return true;
    }

    // POST /api/im/scan
    if (route === 'scan' && method === 'POST') {
      if (options.archiveSource === undefined) {
        fail(res, 501, 'ARCHIVE_NOT_WIRED', '存档源未接线：先落 im_archive_message 并注入 archiveSource');
        return true;
      }
      const body = await readJson(req);
      if (!body.ok) {
        fail(res, 400, 'INVALID_ARGUMENT', body.reason);
        return true;
      }
      const emitted: unknown[] = [];
      try {
        const result = await runScan(
          {
            source: options.archiveSource,
            sink: { emit: async (alert) => void emitted.push(alert) },
            now: clock,
          },
          body.value,
        );
        send(res, 200, { ok: true, data: { ...result, emitted: emitted.length } });
      } catch (error) {
        if (error instanceof ScanError) {
          fail(res, error.code === 'INVALID_QUERY' ? 400 : 500, error.code, error.message);
        } else {
          fail(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
        }
      }
      return true;
    }

    // GET /api/im/archive/status
    if (route === 'archive/status' && method === 'GET') {
      send(res, 200, {
        ok: true,
        data: {
          wired: options.archiveSource !== undefined,
          reason: options.archiveSource === undefined ? 'ARCHIVE_NOT_WIRED' : undefined,
        },
      });
      return true;
    }

    fail(res, 404, 'NOT_FOUND', `未知的 IM 端点: ${method} ${path}`);
    return true;
  }

  return { handle };
}
