/**
 * sync.contract.test.ts —— 多端同步 HTTP 端点契约（/api/im/sync/*）。
 * 不走 PG：createImRoutes 在多端存储未注池时用内存实现，消息源用 syncSource 注入。
 */
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createImRoutes, IM_PREFIX } from './routes.js';
import type { SyncMessageSource } from '../multidevice/index.js';

function makeReq(url: string, method: string, body: unknown): IncomingMessage {
  const r = new EventEmitter() as IncomingMessage;
  (r as { url?: string }).url = url;
  (r as { method?: string }).method = method;
  const text = JSON.stringify(body);
  queueMicrotask(() => {
    r.emit('data', Buffer.from(text));
    r.emit('end');
  });
  return r;
}

function makeRes(): { mock: ServerResponse; captured: () => { status: number; json: Record<string, unknown> } } {
  const out = { status: 0, json: {} as Record<string, unknown> };
  const m = new EventEmitter() as ServerResponse;
  (m as { writeHead: unknown }).writeHead = (status: number) => {
    out.status = status;
    return m;
  };
  (m as { end: unknown }).end = (chunk?: string) => {
    try {
      out.json = JSON.parse(chunk ?? '{}') as Record<string, unknown>;
    } catch {
      out.json = {};
    }
    return m;
  };
  return { mock: m, captured: () => out };
}

const source: SyncMessageSource = {
  async listAfter(conversationId, afterSeq, limit) {
    const all = [1, 2, 3].filter((s) => s > afterSeq);
    const page = all.slice(0, limit);
    return {
      messages: page.map((seq) => ({
        conversationId,
        seq,
        msgId: `m_${seq}`,
        senderId: 'm_1001',
        msgType: 'text',
        text: `t${seq}`,
        eventTime: seq * 1000,
      })),
      hasMore: all.length > limit,
      earliestSeq: 1,
    };
  },
};

function makeRoutes() {
  return createImRoutes({
    syncSource: source,
    now: () => new Date('2026-12-16T00:00:00.000Z'),
  });
}

async function post(routes: ReturnType<typeof createImRoutes>, route: string, body: unknown) {
  const url = `${IM_PREFIX}${route}`;
  const res = makeRes();
  const handled = await routes.handle(makeReq(url, 'POST', body), res.mock, url);
  return { handled, ...res.captured() };
}

describe('多端同步 HTTP 端点契约', () => {
  it('sync/register：登记、幂等、冲突、参数非法', async () => {
    const routes = makeRoutes();
    const ok = await post(routes, 'sync/register', { accountId: 'u1', deviceId: 'dev-1' });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({
      ok: true,
      data: { accountId: 'u1', deviceId: 'dev-1', deviceCount: 1 },
    });

    const again = await post(routes, 'sync/register', { accountId: 'u1', deviceId: 'dev-1' });
    expect(again.status).toBe(200);
    expect((again.json.data as Record<string, unknown>)['deviceCount']).toBe(1);

    const conflict = await post(routes, 'sync/register', { accountId: 'u2', deviceId: 'dev-1' });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toMatchObject({ ok: false, code: 'IM_DEVICE_CONFLICT' });

    const bad = await post(routes, 'sync/register', { accountId: '', deviceId: 'dev-1' });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ ok: false, code: 'IM_INVALID_PARAM' });
  });

  it('sync/resume：未登记 401；登记后返回增量消息+lastSeq；缺参 400', async () => {
    const routes = makeRoutes();
    const unauthorized = await post(routes, 'sync/resume', {
      accountId: 'u1',
      deviceId: 'dev-1',
      conversationId: 'g-1',
      since: 0,
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.json).toMatchObject({ ok: false, code: 'IM_UNAUTHORIZED' });

    await post(routes, 'sync/register', { accountId: 'u1', deviceId: 'dev-1' });
    const ok = await post(routes, 'sync/resume', {
      accountId: 'u1',
      deviceId: 'dev-1',
      conversationId: 'g-1',
      since: 1,
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({
      ok: true,
      data: {
        conversationId: 'g-1',
        since: 1,
        messages: [
          { conversationId: 'g-1', seq: 2, msgId: 'm_2', senderId: 'm_1001', msgType: 'text', text: 't2', eventTime: 2000 },
          { conversationId: 'g-1', seq: 3, msgId: 'm_3', senderId: 'm_1001', msgType: 'text', text: 't3', eventTime: 3000 },
        ],
        events: [],
        readSeq: 0,
        lastSeq: 3,
        hasMore: false,
        resyncRequired: false,
      },
    });

    const bad = await post(routes, 'sync/resume', { accountId: 'u1', deviceId: 'dev-1' });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ ok: false, code: 'IM_INVALID_PARAM' });
  });

  it('sync/read：多端 max 合并，resume 读到共享已读位点', async () => {
    const routes = makeRoutes();
    await post(routes, 'sync/register', { accountId: 'u1', deviceId: 'dev-1' });
    await post(routes, 'sync/register', { accountId: 'u1', deviceId: 'dev-2' });

    const first = await post(routes, 'sync/read', { accountId: 'u1', conversationId: 'g-1', readSeq: 2 });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({
      ok: true,
      data: { conversationId: 'g-1', accountId: 'u1', readSeq: 2, previousReadSeq: 0, advanced: true },
    });

    const lower = await post(routes, 'sync/read', { accountId: 'u1', conversationId: 'g-1', readSeq: 1 });
    expect(lower.json).toMatchObject({ data: { readSeq: 2, advanced: false } });

    const resumed = await post(routes, 'sync/resume', {
      accountId: 'u1',
      deviceId: 'dev-2',
      conversationId: 'g-1',
      since: 3,
    });
    expect((resumed.json.data as Record<string, unknown>)['readSeq']).toBe(2);

    const bad = await post(routes, 'sync/read', { accountId: 'u1', conversationId: 'g-1', readSeq: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ ok: false, code: 'IM_INVALID_PARAM' });
  });

  it('sync/events：写入群成员变更事件并按 eventId 去重，resume 返回事件', async () => {
    const routes = makeRoutes();
    await post(routes, 'sync/register', { accountId: 'u1', deviceId: 'dev-1' });

    const added = await post(routes, 'sync/events', {
      groupId: 'g-1',
      type: 'group.member.added',
      seq: 2,
      memberAccount: 'm_1002',
      eventId: 'evt-1',
      timestamp: 1700000002000,
    });
    expect(added.status).toBe(200);
    expect(added.json).toMatchObject({
      ok: true,
      data: {
        deduped: false,
        event: { eventId: 'evt-1', type: 'group.member.added', groupId: 'g-1', seq: 2, memberAccount: 'm_1002', timestamp: 1700000002000 },
      },
    });

    const dup = await post(routes, 'sync/events', {
      groupId: 'g-1',
      type: 'group.member.added',
      seq: 2,
      memberAccount: 'm_1002',
      eventId: 'evt-1',
    });
    expect((dup.json.data as Record<string, unknown>)['deduped']).toBe(true);

    const resumed = await post(routes, 'sync/resume', {
      accountId: 'u1',
      deviceId: 'dev-1',
      conversationId: 'g-1',
      since: 1,
    });
    expect((resumed.json.data as Record<string, unknown>)['events']).toEqual([
      { eventId: 'evt-1', type: 'group.member.added', groupId: 'g-1', seq: 2, memberAccount: 'm_1002', timestamp: 1700000002000 },
    ]);

    const bad = await post(routes, 'sync/events', {
      groupId: 'g-1',
      type: 'invalid',
      seq: 3,
      memberAccount: 'm_1',
    });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ ok: false, code: 'IM_INVALID_PARAM' });
  });
});
