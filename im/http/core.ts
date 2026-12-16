/**
 * http/core.ts —— IM HTTP 层公共设施：前缀常量、响应判别式写法、请求体读取。
 * 不承载任何业务逻辑与腾讯云细节。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

export const IM_PREFIX = '/api/im/';
export const MAX_BODY_BYTES = 256 * 1024;

export interface HandlerResponse {
  ok: boolean;
  data?: unknown;
  code?: string;
  message?: string;
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

export function fail(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { ok: false, code, message });
}

export function readJson(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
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

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
