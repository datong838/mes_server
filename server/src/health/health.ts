/**
 * T-L1-cloud-dev / L1.cloud-dev（模块 TNET，域 live）
 * 健康检查服务：真实 HTTP 进程，GET /healthz 返回 200。
 *
 * 分层说明（单文件内合并）：
 *  - handler: 入参校验 + 路由编排 + 错误码
 *  - service: 业务逻辑（健康状态聚合）
 *  - repo:    数据访问（进程/运行时信息读取）
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

/** 统一错误码 */
export const ErrorCode = {
  OK: 'OK',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  NOT_FOUND: 'NOT_FOUND',
  BAD_REQUEST: 'BAD_REQUEST',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface HealthPayload {
  readonly status: 'ok' | 'degraded';
  readonly service: string;
  readonly module: string;
  readonly domain: string;
  readonly uptimeSec: number;
  readonly pid: number;
  readonly nodeVersion: string;
  readonly timestamp: string;
}

export interface ApiResult<T> {
  readonly code: ErrorCodeValue;
  readonly data: T | null;
  readonly message: string;
}

/* ------------------------------------------------------------------ */
/* repo: 数据访问层 —— 读取运行时/进程信息                              */
/* ------------------------------------------------------------------ */

export interface RuntimeSnapshot {
  readonly pid: number;
  readonly nodeVersion: string;
  readonly uptimeSec: number;
}

export function readRuntimeSnapshot(): RuntimeSnapshot {
  return {
    pid: process.pid,
    nodeVersion: process.versions.node,
    uptimeSec: Math.floor(process.uptime()),
  };
}

/* ------------------------------------------------------------------ */
/* service: 业务层 —— 聚合健康状态                                      */
/* ------------------------------------------------------------------ */

export const SERVICE_NAME = 'tnet-live-cloud-dev';
export const MODULE_NAME = 'TNET';
export const DOMAIN_NAME = 'live';

export function buildHealthPayload(now: Date = new Date()): HealthPayload {
  const snap = readRuntimeSnapshot();
  const healthy = snap.pid > 0 && snap.nodeVersion.length > 0;
  return {
    status: healthy ? 'ok' : 'degraded',
    service: SERVICE_NAME,
    module: MODULE_NAME,
    domain: DOMAIN_NAME,
    uptimeSec: snap.uptimeSec,
    pid: snap.pid,
    nodeVersion: snap.nodeVersion,
    timestamp: now.toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* handler: 入参校验 + 编排 + 错误码                                    */
/* ------------------------------------------------------------------ */

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function fail(res: ServerResponse, status: number, code: ErrorCodeValue, message: string): void {
  const body: ApiResult<never> = { code, data: null, message };
  sendJson(res, status, body);
}

/** 解析请求路径（去掉 query/hash），非法 URL 返回 null */
export function parsePathname(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
  try {
    const url = new URL(rawUrl, 'http://localhost');
    return url.pathname;
  } catch {
    return null;
  }
}

/** 校验 HTTP 方法是否被允许 */
export function isMethodAllowed(method: string | undefined): boolean {
  return method === 'GET' || method === 'HEAD';
}

export function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const pathname = parsePathname(req.url);
  if (pathname === null) {
    fail(res, 400, ErrorCode.BAD_REQUEST, 'invalid request url');
    return;
  }

  if (pathname !== '/healthz') {
    fail(res, 404, ErrorCode.NOT_FOUND, `route not found: ${pathname}`);
    return;
  }

  if (!isMethodAllowed(req.method)) {
    res.setHeader('allow', 'GET, HEAD');
    fail(res, 405, ErrorCode.METHOD_NOT_ALLOWED, `method not allowed: ${req.method ?? 'unknown'}`);
    return;
  }

  try {
    const payload = buildHealthPayload();
    const body: ApiResult<HealthPayload> = {
      code: ErrorCode.OK,
      data: payload,
      message: 'healthy',
    };
    sendJson(res, 200, body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    fail(res, 500, ErrorCode.INTERNAL, message);
  }
}

/* ------------------------------------------------------------------ */
/* 进程入口                                                             */
/* ------------------------------------------------------------------ */

export function createHealthServer(): Server {
  return createServer(handleRequest);
}

export function resolvePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 8080;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`invalid PORT: ${raw}`);
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT out of range: ${raw}`);
  }
  return port;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  try {
    return fileURLToPath(import.meta.url) === entry;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const port = resolvePort(process.env.PORT);
  const server = createHealthServer();
  server.listen(port, '0.0.0.0', () => {
    process.stdout.write(`[health] ${SERVICE_NAME} listening on :${port}\n`);
  });
  const shutdown = (signal: string): void => {
    process.stdout.write(`[health] received ${signal}, shutting down\n`);
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
