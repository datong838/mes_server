/**
 * routes.ts —— 鉴权 HTTP 路由（/api/auth/*）。
 *
 * 独立前缀，不进 594 契约（否则契约自检数字会变）；响应字段与契约
 * auth.login.response / auth.whoami.response 逐字对齐，前端可直接消费。
 *
 * 状态码映射：
 *   INVALID_ARGUMENT                    400
 *   INVALID_CREDENTIALS                 401
 *   TOKEN_INVALID / TOKEN_EXPIRED / TOKEN_REUSED  401
 *   ACCOUNT_DISABLED / ACCOUNT_LOCKED   403
 *   TENANT_NOT_FOUND                    404
 *   INTERNAL_ERROR                      500
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthErrorCode, AuthService } from './service.js';

const MAX_BODY = 64 * 1024;

export const AUTH_PREFIX = '/api/auth/';

const STATUS: Record<AuthErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  INVALID_CREDENTIALS: 401,
  TOKEN_INVALID: 401,
  TOKEN_EXPIRED: 401,
  TOKEN_REUSED: 401,
  ACCOUNT_DISABLED: 403,
  ACCOUNT_LOCKED: 403,
  TENANT_NOT_FOUND: 404,
  INTERNAL_ERROR: 500,
};

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readJson(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let settled = false;
    req.on('data', (c: Buffer) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY) {
        settled = true;
        req.resume();
        resolve({ ok: false, reason: 'body too large' });
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.length === 0) { resolve({ ok: true, value: {} }); return; }
      try { resolve({ ok: true, value: JSON.parse(text) }); }
      catch { resolve({ ok: false, reason: 'body is not valid JSON' }); }
    });
    req.on('error', () => {
      if (!settled) { settled = true; resolve({ ok: false, reason: 'request stream error' }); }
    });
  });
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers['authorization'];
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

export interface AuthRoutes {
  /** 返回 true 表示该请求已被鉴权路由处理。 */
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean>;
}

export function createAuthRoutes(auth: AuthService): AuthRoutes {
  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (!path.startsWith(AUTH_PREFIX)) return false;
    const action = path.slice(AUTH_PREFIX.length).split('?')[0].replace(/\/$/, '');
    const method = req.method ?? 'GET';

    try {
      if (action === 'login' && method === 'POST') {
        const body = await readJson(req);
        if (!body.ok) { send(res, 400, { code: 'INVALID_ARGUMENT', message: body.reason }); return true; }
        const r = await auth.login(body.value as { username: string; password: string; tenantId?: string });
        if (!r.ok) { send(res, STATUS[r.error.code], r.error); return true; }
        send(res, 200, r.value);
        return true;
      }

      if (action === 'refresh' && method === 'POST') {
        const body = await readJson(req);
        if (!body.ok) { send(res, 400, { code: 'INVALID_ARGUMENT', message: body.reason }); return true; }
        const { refreshToken } = body.value as { refreshToken?: string };
        const r = await auth.refresh(refreshToken ?? '');
        if (!r.ok) { send(res, STATUS[r.error.code], r.error); return true; }
        send(res, 200, r.value);
        return true;
      }

      if (action === 'logout' && method === 'POST') {
        req.resume();
        const token = bearer(req);
        if (!token) { send(res, 401, { code: 'TOKEN_INVALID', message: 'missing bearer token' }); return true; }
        const r = await auth.logout(token);
        if (!r.ok) { send(res, STATUS[r.error.code], r.error); return true; }
        send(res, 200, r.value);
        return true;
      }

      if (action === 'whoami' && method === 'GET') {
        req.resume();
        const token = bearer(req);
        if (!token) {
          // AUTH_MODE=off（开发/演练）：未登录也给展示身份（租户名），不含任何权限；
          // 这样顶栏能显示真实经营主体，而不是写死"一厂"。AUTH_MODE=on 时仍然 401。
          const mode = (process.env.AUTH_MODE ?? 'off').toLowerCase();
          if (mode !== 'on') {
            const g = await auth.guestIdentity();
            send(res, 200, {
              userId: null, username: '(未登录)', roles: [],
              tenantId: g.tenantId, tenantName: g.tenantName, actorName: null, authMode: 'off',
              staffActive: g.staffActive, staffTotal: g.staffTotal,
            });
            return true;
          }
          send(res, 401, { code: 'TOKEN_INVALID', message: 'missing bearer token' });
          return true;
        }
        const r = await auth.whoami(token);
        if (!r.ok) { send(res, STATUS[r.error.code], r.error); return true; }
        send(res, 200, r.value);
        return true;
      }

      send(res, 404, { code: 'NOT_FOUND', message: `no auth route: ${method} ${path}` });
      return true;
    } catch (e) {
      if (process.env.M3_DEBUG === '1') console.error('[auth-throw]', (e as Error).stack);
      send(res, 500, { code: 'INTERNAL_ERROR', message: (e as Error).message });
      return true;
    }
  }

  return { handle };
}
