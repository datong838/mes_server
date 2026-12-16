import { describe, expect, it } from 'vitest';
import { InMemoryMultiDeviceStore } from './store.js';
import { MultiDeviceSyncService, type SyncMessageSource } from './service.js';
import { createArchiveSyncSource } from './archive-source.js';
import type { PgArchiveStore } from '../archive/store/sql.js';
import { MAX_RESUME_BATCH, MultiDeviceError } from './types.js';

function sourceFrom(seqs: number[], earliestSeq?: number | null): SyncMessageSource {
  return {
    async listAfter(conversationId, afterSeq, limit) {
      const all = seqs.filter((s) => s > afterSeq).sort((a, b) => a - b);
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
        earliestSeq:
          earliestSeq === undefined ? (seqs.length > 0 ? Math.min(...seqs) : null) : earliestSeq,
      };
    },
  };
}

function makeService(source?: SyncMessageSource) {
  const store = new InMemoryMultiDeviceStore();
  let nowMs = 1_700_000_000_000;
  const service = new MultiDeviceSyncService({
    store,
    ...(source !== undefined ? { source } : {}),
    now: () => nowMs,
  });
  return {
    store,
    service,
    tick: (ms = 1000) => {
      nowMs += ms;
      return nowMs;
    },
  };
}

async function expectCode(fn: () => Promise<unknown>, code: string): Promise<void> {
  await expect(fn()).rejects.toSatisfy(
    (err: unknown) => err instanceof MultiDeviceError && err.code === code,
  );
}

describe('多端同步：设备登记', () => {
  it('参数非法返回 IM_INVALID_PARAM', async () => {
    const { service } = makeService();
    await expectCode(() => service.registerDevice({ accountId: '', deviceId: 'd1' }), 'IM_INVALID_PARAM');
    await expectCode(() => service.registerDevice({ accountId: 'u1', deviceId: 123 }), 'IM_INVALID_PARAM');
  });

  it('登记成功且重复登记幂等（只刷新 lastSeenAt）', async () => {
    const { service, tick } = makeService();
    const first = await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    expect(first).toMatchObject({ accountId: 'u1', deviceId: 'd1', deviceCount: 1 });
    tick();
    const second = await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    expect(second.registeredAt).toBe(first.registeredAt);
    expect(second.deviceCount).toBe(1);
  });

  it('同一 deviceId 被不同账号占用返回 IM_DEVICE_CONFLICT', async () => {
    const { service } = makeService();
    await service.registerDevice({ accountId: 'u1', deviceId: 'd-shared' });
    await expectCode(
      () => service.registerDevice({ accountId: 'u2', deviceId: 'd-shared' }),
      'IM_DEVICE_CONFLICT',
    );
  });

  it('每账号最多 8 台设备，第 9 台返回 IM_DEVICE_LIMIT_EXCEEDED', async () => {
    const { service } = makeService();
    for (let i = 0; i < 8; i += 1) {
      const r = await service.registerDevice({ accountId: 'u1', deviceId: `d${i}` });
      expect(r.deviceCount).toBe(i + 1);
    }
    await expectCode(
      () => service.registerDevice({ accountId: 'u1', deviceId: 'd8' }),
      'IM_DEVICE_LIMIT_EXCEEDED',
    );
  });
});

describe('多端同步：resume 增量回放', () => {
  it('未登记设备返回 IM_UNAUTHORIZED', async () => {
    const { service } = makeService(sourceFrom([1, 2, 3]));
    await expectCode(
      () => service.resume({ accountId: 'u1', deviceId: 'unknown', conversationId: 'g-1', since: 0 }),
      'IM_UNAUTHORIZED',
    );
  });

  it('按 since 返回增量消息与 lastSeq', async () => {
    const { service } = makeService(sourceFrom([1, 2, 3, 4]));
    await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    const r = await service.resume({ accountId: 'u1', deviceId: 'd1', conversationId: 'g-1', since: 2 });
    expect(r.messages.map((m) => m.seq)).toEqual([3, 4]);
    expect(r.lastSeq).toBe(4);
    expect(r.hasMore).toBe(false);
    expect(r.resyncRequired).toBe(false);
    expect(r.readSeq).toBe(0);

    const noNew = await service.resume({ accountId: 'u1', deviceId: 'd1', conversationId: 'g-1', since: 4 });
    expect(noNew.messages).toEqual([]);
    expect(noNew.lastSeq).toBe(4);
  });

  it('since 缺省为 0', async () => {
    const { service } = makeService(sourceFrom([1, 2]));
    await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    const r = await service.resume({ accountId: 'u1', deviceId: 'd1', conversationId: 'g-1' });
    expect(r.since).toBe(0);
    expect(r.messages.map((m) => m.seq)).toEqual([1, 2]);
  });

  it('单批最多 500 条并返回 hasMore，翻页后取完', async () => {
    const seqs = Array.from({ length: 620 }, (_, i) => i + 1);
    const { service } = makeService(sourceFrom(seqs));
    await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    const first = await service.resume({ accountId: 'u1', deviceId: 'd1', conversationId: 'g-1', since: 0 });
    expect(first.messages).toHaveLength(MAX_RESUME_BATCH);
    expect(first.hasMore).toBe(true);
    expect(first.lastSeq).toBe(500);

    const second = await service.resume({
      accountId: 'u1',
      deviceId: 'd1',
      conversationId: 'g-1',
      since: first.lastSeq,
    });
    expect(second.messages).toHaveLength(120);
    expect(second.messages[0]!.seq).toBe(501);
    expect(second.hasMore).toBe(false);
    expect(second.lastSeq).toBe(620);
  });

  it('增量窗口过期（since+1 < 最早可回放 seq）返回 resyncRequired 且不返回消息', async () => {
    const { service } = makeService(sourceFrom([5, 6, 7], 5));
    await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    const expired = await service.resume({
      accountId: 'u1',
      deviceId: 'd1',
      conversationId: 'g-1',
      since: 2,
    });
    expect(expired.resyncRequired).toBe(true);
    expect(expired.messages).toEqual([]);
    expect(expired.hasMore).toBe(false);

    const edge = await service.resume({
      accountId: 'u1',
      deviceId: 'd1',
      conversationId: 'g-1',
      since: 4,
    });
    expect(edge.resyncRequired).toBe(false);
    expect(edge.messages.map((m) => m.seq)).toEqual([5, 6, 7]);
  });

  it('参数非法返回 IM_INVALID_PARAM', async () => {
    const { service } = makeService();
    await expectCode(
      () => service.resume({ accountId: 'u1', deviceId: 'd1', conversationId: '', since: 0 }),
      'IM_INVALID_PARAM',
    );
    await expectCode(
      () => service.resume({ accountId: 'u1', deviceId: 'd1', conversationId: 'g-1', since: -1 }),
      'IM_INVALID_PARAM',
    );
  });
});

describe('多端同步：已读位点（多端共享 / max 合并 / 幂等）', () => {
  it('单调 max 合并、重复上报无副作用、多端共享同一位点', async () => {
    const { service } = makeService();
    await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    await service.registerDevice({ accountId: 'u1', deviceId: 'd2' });

    const a = await service.markRead({ accountId: 'u1', conversationId: 'g-1', readSeq: 10 });
    expect(a).toMatchObject({ readSeq: 10, previousReadSeq: 0, advanced: true });

    // 另一台设备上报更小的位点：不回退
    const b = await service.markRead({ accountId: 'u1', conversationId: 'g-1', readSeq: 5 });
    expect(b).toMatchObject({ readSeq: 10, previousReadSeq: 10, advanced: false });

    // 重复上报相同位点：幂等无副作用
    const dup = await service.markRead({ accountId: 'u1', conversationId: 'g-1', readSeq: 10 });
    expect(dup).toMatchObject({ readSeq: 10, advanced: false });

    // 推进位点
    const c = await service.markRead({ accountId: 'u1', conversationId: 'g-1', readSeq: 12 });
    expect(c).toMatchObject({ readSeq: 12, previousReadSeq: 10, advanced: true });

    // 设备 d2 resume 能读到同一已读位点
    const r = await service.resume({ accountId: 'u1', deviceId: 'd2', conversationId: 'g-1', since: 0 });
    expect(r.readSeq).toBe(12);
    expect(await service.getReadSeq('u1', 'g-1')).toBe(12);
  });

  it('不同账号的已读位点隔离', async () => {
    const { service } = makeService();
    await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    await service.registerDevice({ accountId: 'u2', deviceId: 'd2' });
    await service.markRead({ accountId: 'u1', conversationId: 'g-1', readSeq: 9 });
    const r2 = await service.resume({ accountId: 'u2', deviceId: 'd2', conversationId: 'g-1', since: 0 });
    expect(r2.readSeq).toBe(0);
  });

  it('readSeq 非法返回 IM_INVALID_PARAM', async () => {
    const { service } = makeService();
    await expectCode(
      () => service.markRead({ accountId: 'u1', conversationId: 'g-1', readSeq: -3 }),
      'IM_INVALID_PARAM',
    );
    await expectCode(
      () => service.markRead({ accountId: 'u1', conversationId: 'g-1', readSeq: 1.5 }),
      'IM_INVALID_PARAM',
    );
  });
});

describe('多端同步：群成员变更事件（eventId 去重）', () => {
  it('写入事件并按 eventId 幂等去重，resume 按 seq 返回', async () => {
    const { service } = makeService();
    await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });

    const added = await service.ingestGroupEvent({
      groupId: 'g-1',
      type: 'group.member.added',
      seq: 3,
      memberAccount: 'm_1002',
      eventId: 'evt-1',
      timestamp: 1700000003000,
    });
    expect(added.deduped).toBe(false);
    expect(added.event).toMatchObject({
      eventId: 'evt-1',
      type: 'group.member.added',
      groupId: 'g-1',
      seq: 3,
      memberAccount: 'm_1002',
    });

    const duplicate = await service.ingestGroupEvent({
      groupId: 'g-1',
      type: 'group.member.added',
      seq: 3,
      memberAccount: 'm_1002',
      eventId: 'evt-1',
    });
    expect(duplicate.deduped).toBe(true);

    const removed = await service.ingestGroupEvent({
      groupId: 'g-1',
      type: 'group.member.removed',
      seq: 5,
      memberAccount: 'm_1002',
      eventId: 'evt-2',
      timestamp: 1700000005000,
    });
    expect(removed.deduped).toBe(false);

    const resume = await service.resume({ accountId: 'u1', deviceId: 'd1', conversationId: 'g-1', since: 2 });
    expect(resume.events.map((e) => e.eventId)).toEqual(['evt-1', 'evt-2']);
    expect(resume.lastSeq).toBe(5);

    const after = await service.resume({ accountId: 'u1', deviceId: 'd1', conversationId: 'g-1', since: 3 });
    expect(after.events.map((e) => e.eventId)).toEqual(['evt-2']);
  });

  it('eventId 缺省按 groupId:seq:type:memberAccount 派生（稳定可去重）', async () => {
    const { service } = makeService();
    await service.registerDevice({ accountId: 'u1', deviceId: 'd1' });
    const first = await service.ingestGroupEvent({
      groupId: 'g-1',
      type: 'group.member.removed',
      seq: 8,
      memberAccount: 'm_2001',
    });
    const second = await service.ingestGroupEvent({
      groupId: 'g-1',
      type: 'group.member.removed',
      seq: 8,
      memberAccount: 'm_2001',
    });
    expect(first.event.eventId).toBe('g-1:8:group.member.removed:m_2001');
    expect(second.deduped).toBe(true);
  });

  it('非法事件类型/参数返回 IM_INVALID_PARAM', async () => {
    const { service } = makeService();
    await expectCode(
      () =>
        service.ingestGroupEvent({
          groupId: 'g-1',
          type: 'group.member.weird',
          seq: 1,
          memberAccount: 'm_1',
        }),
      'IM_INVALID_PARAM',
    );
    await expectCode(
      () =>
        service.ingestGroupEvent({
          groupId: 'g-1',
          type: 'group.member.added',
          seq: -1,
          memberAccount: 'm_1',
        }),
      'IM_INVALID_PARAM',
    );
  });
});

describe('归档库消息源适配 createArchiveSyncSource', () => {
  it('limit+1 判定 hasMore、映射安全字段、earliestSeq 转 null', async () => {
    const calls: Array<{ afterSeq: number; limit: number }> = [];
    const fakeStore = {
      async listAfterSeq(_tenant: string, _groupId: string, afterSeq: number, limit: number) {
        calls.push({ afterSeq, limit });
        return [2, 3, 4].map((seq) => ({
          msgId: `m_${seq}`,
          senderId: 'm_1001',
          msgType: 'text',
          text: `t${seq}`,
          seq,
          eventTime: seq * 1000,
        }));
      },
      async minSeq() {
        return 0;
      },
    } as unknown as PgArchiveStore;

    const source = createArchiveSyncSource(fakeStore, 'tenant-1');
    const page = await source.listAfter('g-1', 1, 2);
    expect(calls[0]).toEqual({ afterSeq: 1, limit: 3 });
    expect(page.hasMore).toBe(true);
    expect(page.messages.map((m) => m.seq)).toEqual([2, 3]);
    expect(page.earliestSeq).toBeNull();
    expect(page.messages[0]).not.toHaveProperty('raw');
    expect(page.messages[0]).toEqual({
      conversationId: 'g-1',
      seq: 2,
      msgId: 'm_2',
      senderId: 'm_1001',
      msgType: 'text',
      text: 't2',
      eventTime: 2000,
    });
  });
});
