/**
 * routes.test.ts —— 覆盖新增的 GET /api/im/messages 只读拉消息端点。
 * 用注入 transport（不联网）+ mock req/res，验证参数校验、字段脱敏、成功结构。
 */
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createImRoutes, IM_PREFIX } from './routes.js';
import { setHttpTransport } from '../poll/fetch.js';

function req(url: string, method = 'GET'): IncomingMessage {
  const r = new EventEmitter() as IncomingMessage;
  (r as { url?: string }).url = url;
  (r as { method?: string }).method = method;
  return r;
}

interface Captured {
  status: number;
  headers: Record<string, string | string[] | number>;
  body: string;
  json: { ok?: boolean; code?: string; message?: string; data?: unknown };
}

function res(): { mock: ServerResponse; captured: () => Captured } {
  const out: Captured = { status: 0, headers: {}, body: '', json: {} };
  const m = new EventEmitter() as ServerResponse;
  (m as { writeHead: unknown }).writeHead = (status: number, headers: Record<string, string | string[] | number>) => {
    out.status = status;
    out.headers = headers;
    return m;
  };
  (m as { end: unknown }).end = (chunk?: string) => {
    out.body = chunk ?? '';
    try {
      out.json = JSON.parse(out.body);
    } catch {
      out.json = {};
    }
    return m;
  };
  return { mock: m, captured: () => out };
}

const REPLY_OK = JSON.stringify({
  ActionStatus: 'OK',
  ErrorCode: 0,
  ErrorInfo: 'ok',
  RspMsgList: [
    {
      From_Account: 'm_1002',
      MsgSeq: 7,
      MsgRandom: 12345,
      MsgTimeStamp: 1700000000,
      MsgBody: [{ MsgType: 'TIMTextElem', MsgContent: { Text: '请核对成本' } }],
      SecretField: '不该外泄',
    },
  ],
});

describe('GET /api/im/messages', () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    process.env.IM_SDKAPPID = '1600175729';
    process.env.IM_SECRETKEY = 'test-secret-not-real';
    process.env.IM_ADMIN_IDENTIFIER = 'administrator';
    setHttpTransport(async () => ({ statusCode: 200, body: REPLY_OK }));
  });

  afterEach(() => {
    process.env = { ...prevEnv };
    setHttpTransport(null);
  });

  const handle = async (url: string) => {
    const routes = createImRoutes();
    const r = req(url);
    const s = res();
    const handled = await routes.handle(r, s.mock, url.split('?')[0]);
    return { handled, out: s.captured() };
  };

  it('缺少 groupId 返回 400', async () => {
    const { handled, out } = await handle(`${IM_PREFIX}messages`);
    expect(handled).toBe(true);
    expect(out.status).toBe(400);
    expect(out.json.code).toBe('INVALID_ARGUMENT');
  });

  it('lastSeq 非整数返回 400', async () => {
    const { out } = await handle(`${IM_PREFIX}messages?groupId=g-1&lastSeq=abc`);
    expect(out.status).toBe(400);
    expect(out.json.code).toBe('INVALID_ARGUMENT');
  });

  it('count 越界返回 400', async () => {
    const { out } = await handle(`${IM_PREFIX}messages?groupId=g-1&count=101`);
    expect(out.status).toBe(400);
  });

  it('成功返回归一化消息，且不泄露 raw 字段', async () => {
    const { handled, out } = await handle(`${IM_PREFIX}messages?groupId=g-1&lastSeq=0&count=20`);
    expect(handled).toBe(true);
    expect(out.status).toBe(200);
    expect(out.json.ok).toBe(true);
    const data = out.json.data as { messages: Array<Record<string, unknown>>; lastSeq: number };
    expect(data.messages).toHaveLength(1);
    expect(data.messages[0]).toMatchObject({
      senderId: 'm_1002',
      seq: 7,
      msgType: 'text',
      text: '请核对成本',
    });
    expect(data.messages[0]).not.toHaveProperty('raw');
    expect(data.messages[0]).not.toHaveProperty('SecretField');
    expect(JSON.stringify(data)).not.toContain('不该外泄');
    expect(data.lastSeq).toBe(7);
  });

  it('非本前缀路径不接管', async () => {
    const routes = createImRoutes();
    const handled = await routes.handle(req('/api/tnet/foo'), res().mock, '/api/tnet/foo');
    expect(handled).toBe(false);
  });
});
