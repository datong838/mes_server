/**
 * contract.golden.test.ts —— IM 服务端 8 个 HTTP 端点的契约快照（波 0 冻结基线）。
 *
 * 目的：重构 cloud/im 内部结构时，任何对端点状态码 / 判别式结构 / 字段名 / 字段类型
 * 的改动都会在这里显性失败。只断言稳定契约（键名与类型、关键取值），不断言随机值。
 *
 * 端点清单（与 routes.ts 头注释一致）：
 *   GET  /api/im/health
 *   POST /api/im/usersig
 *   POST /api/im/send
 *   POST /api/im/scan
 *   GET  /api/im/archive/status
 *   GET  /api/im/groups
 *   GET  /api/im/messages
 *   POST /api/im/group-message/send
 */
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createImRoutes, IM_PREFIX } from './routes.js';
import { setHttpTransport } from '../poll/fetch.js';

function makeReq(url: string, method = 'GET', body?: unknown): IncomingMessage {
  const r = new EventEmitter() as IncomingMessage;
  (r as { url?: string }).url = url;
  (r as { method?: string }).method = method;
  if (body !== undefined) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    queueMicrotask(() => {
      r.emit('data', Buffer.from(text));
      r.emit('end');
    });
  }
  return r;
}

interface Captured {
  status: number;
  body: string;
  json: { ok?: boolean; code?: string; message?: string; data?: unknown };
}

function makeRes(): { mock: ServerResponse; captured: () => Captured } {
  const out: Captured = { status: 0, body: '', json: {} };
  const m = new EventEmitter() as ServerResponse;
  (m as { writeHead: unknown }).writeHead = (status: number) => {
    out.status = status;
    return m;
  };
  (m as { end: unknown }).end = (chunk?: string) => {
    out.body = chunk ?? '';
    try {
      out.json = JSON.parse(out.body) as Captured['json'];
    } catch {
      out.json = {};
    }
    return m;
  };
  return { mock: m, captured: () => out };
}

/** 把值压成「结构形状」：对象按 key 排序，数组只保留元素形状，标量只保留 typeof。 */
function shapeOf(value: unknown): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length === 0 ? [] : [shapeOf(value[0])];
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(rec)
        .sort()
        .map((k) => [k, shapeOf(rec[k])]),
    );
  }
  return typeof value;
}

async function call(
  url: string,
  opts: { method?: string; body?: unknown; routes?: ReturnType<typeof createImRoutes> } = {},
) {
  const routes = opts.routes ?? createImRoutes();
  const path = url.split('?')[0] ?? url;
  const req = makeReq(url, opts.method ?? 'GET', opts.body);
  const res = makeRes();
  const handled = await routes.handle(req, res.mock, path);
  return { handled, out: res.captured() };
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
    },
  ],
});

describe('IM HTTP 契约黄金快照', () => {
  const prevEnv = { ...process.env };
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.IM_SDKAPPID = '1600175729';
    process.env.IM_SECRETKEY = 'test-secret-not-real';
    process.env.IM_ADMIN_IDENTIFIER = 'administrator';
    setHttpTransport(async () => ({ statusCode: 200, body: REPLY_OK }));
  });

  afterEach(() => {
    process.env = { ...prevEnv };
    setHttpTransport(null);
    globalThis.fetch = realFetch;
  });

  it('1) GET /api/im/health 契约', async () => {
    const { handled, out } = await call(`${IM_PREFIX}health`);
    expect(handled).toBe(true);
    expect(out.status).toBe(200);
    expect(out.json.ok).toBe(true);
    expect(shapeOf(out.json)).toEqual({
      data: {
        adminIdentifier: 'string',
        agents: 'number',
        archiveWired: 'boolean',
        sdkAppId: 'number',
        secretConfigured: 'boolean',
      },
      ok: 'boolean',
    });
    const data = out.json.data as Record<string, unknown>;
    expect(data['sdkAppId']).toBe(1600175729);
    expect(data['secretConfigured']).toBe(true);
    expect(data['archiveWired']).toBe(false);
  });

  it('2) POST /api/im/usersig 契约', async () => {
    const ok = await call(`${IM_PREFIX}usersig`, {
      method: 'POST',
      body: { identifier: 'm_1001', expireSeconds: 60 },
    });
    expect(ok.out.status).toBe(200);
    expect(shapeOf(ok.out.json)).toEqual({
      data: {
        expireAt: 'number',
        identifier: 'string',
        issuedAt: 'number',
        sdkAppId: 'number',
        userSig: 'string',
      },
      ok: 'boolean',
    });
    const d = ok.out.json.data as Record<string, unknown>;
    expect(d['identifier']).toBe('m_1001');
    expect(d['sdkAppId']).toBe(1600175729);
    expect(Number(d['expireAt']) - Number(d['issuedAt'])).toBe(60);

    const bad = await call(`${IM_PREFIX}usersig`, { method: 'POST', body: {} });
    expect(bad.out.status).toBe(400);
    expect(bad.out.json).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(typeof bad.out.json.message).toBe('string');
  });

  it('3) POST /api/im/send 契约（成功 + 幂等 + 未知账号）', async () => {
    const requestId = `golden-${Math.random().toString(36).slice(2)}`;
    const payload = {
      fromAgentId: 'agent_qa_assistant',
      toAgentId: 'agent_delivery_tracker',
      templateId: 'system_notice',
      variables: { content: '契约快照' },
      requestId,
    };
    const first = await call(`${IM_PREFIX}send`, { method: 'POST', body: payload });
    expect(first.out.status).toBe(200);
    expect(shapeOf(first.out.json)).toEqual({
      data: {
        body: 'string',
        duplicate: 'boolean',
        messageId: 'string',
        sentAt: 'string',
        title: 'string',
      },
      ok: 'boolean',
    });
    expect((first.out.json.data as Record<string, unknown>)['duplicate']).toBe(false);

    const second = await call(`${IM_PREFIX}send`, { method: 'POST', body: payload });
    expect(second.out.status).toBe(200);
    expect((second.out.json.data as Record<string, unknown>)['duplicate']).toBe(true);

    const unknown = await call(`${IM_PREFIX}send`, {
      method: 'POST',
      body: { ...payload, fromAgentId: 'agent_not_exist', requestId: `${requestId}-x` },
    });
    expect(unknown.out.status).toBe(404);
    expect(unknown.out.json).toMatchObject({ ok: false, code: 'UNKNOWN_AGENT' });
  });

  it('4) POST /api/im/scan 契约（未接源 501 + 注入源 200）', async () => {
    const notWired = await call(`${IM_PREFIX}scan`, { method: 'POST', body: {} });
    expect(notWired.out.status).toBe(501);
    expect(notWired.out.json).toMatchObject({ ok: false, code: 'ARCHIVE_NOT_WIRED' });

    const routes = createImRoutes({
      archiveSource: { listArchivedMessages: async () => [] },
    });
    const wired = await call(`${IM_PREFIX}scan`, { method: 'POST', body: {}, routes });
    expect(wired.out.status).toBe(200);
    expect(wired.out.json).toEqual({ ok: true, data: { scanned: 0, alerts: [], emitted: 0 } });

    const bad = await call(`${IM_PREFIX}scan`, {
      method: 'POST',
      body: { limit: 'not-a-number' },
      routes,
    });
    expect(bad.out.status).toBe(400);
    expect(bad.out.json).toMatchObject({ ok: false, code: 'INVALID_QUERY' });
  });

  it('5) GET /api/im/archive/status 契约（未接库）', async () => {
    const { out } = await call(`${IM_PREFIX}archive/status`);
    expect(out.status).toBe(200);
    expect(out.json).toEqual({
      ok: true,
      data: { wired: false, reason: 'ARCHIVE_NOT_WIRED' },
    });
  });

  it('6) GET /api/im/groups 契约', async () => {
    const { out } = await call(`${IM_PREFIX}groups`);
    expect(out.status).toBe(200);
    expect(out.json.ok).toBe(true);
    const data = out.json.data as {
      tenantId: string | null;
      updatedAt: string | null;
      groups: Array<Record<string, unknown>>;
      memberNames: Record<string, string>;
    };
    expect(Object.keys(data).sort()).toEqual(['groups', 'memberNames', 'tenantId', 'updatedAt']);
    expect(Array.isArray(data.groups)).toBe(true);
    expect(data.groups.length).toBeGreaterThan(0);
    expect(Object.keys(data.groups[0]!).sort()).toEqual([
      'groupId',
      'key',
      'members',
      'name',
      'visualName',
    ]);
    expect(typeof data.memberNames).toBe('object');
  });

  it('7) GET /api/im/messages 契约（成功 + 校验失败）', async () => {
    const { out } = await call(`${IM_PREFIX}messages?groupId=g-1&lastSeq=0&count=20`);
    expect(out.status).toBe(200);
    expect(shapeOf(out.json)).toEqual({
      data: {
        groupId: 'string',
        hasMore: 'boolean',
        lastSeq: 'number',
        messages: [
          {
            eventTime: 'number',
            msgId: 'string',
            msgType: 'string',
            senderId: 'string',
            seq: 'number',
            text: 'string',
          },
        ],
      },
      ok: 'boolean',
    });

    const bad = await call(`${IM_PREFIX}messages`);
    expect(bad.out.status).toBe(400);
    expect(bad.out.json).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
  });

  it('8) POST /api/im/group-message/send 契约（成功 + 缺凭据 + 缺参）', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ActionStatus: 'OK', ErrorCode: 0, MsgSeq: 12, MsgId: 'mid_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const ok = await call(`${IM_PREFIX}group-message/send`, {
      method: 'POST',
      body: { groupId: '@TGS#1YUGY3GV5', text: 'hi', fromAccount: 'm_1001' },
    });
    expect(ok.out.status).toBe(200);
    expect(ok.out.json).toEqual({
      ok: true,
      data: { msgSeq: 12, msgId: 'mid_1', groupId: '@TGS#1YUGY3GV5' },
    });

    const bad = await call(`${IM_PREFIX}group-message/send`, {
      method: 'POST',
      body: { groupId: '', text: '' },
    });
    expect(bad.out.status).toBe(400);
    expect(bad.out.json).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    delete process.env.IM_SDKAPPID;
    delete process.env.IM_SECRETKEY;
    const noCreds = await call(`${IM_PREFIX}group-message/send`, {
      method: 'POST',
      body: { groupId: '@TGS#1YUGY3GV5', text: 'hi' },
    });
    expect(noCreds.out.status).toBe(500);
    expect(noCreds.out.json).toMatchObject({ ok: false, code: 'IM_CREDENTIALS_MISSING' });
  });
});
