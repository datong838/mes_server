import { describe, expect, it } from 'vitest';
import { findGaps, runArchivePull, type ArchiveWritePort, type MessagePullPort } from './pump.js';
import type { NormalizedMessage } from '../poll/messages.js';

const TENANT = '11111111-1111-4111-8111-111111111111';

function msg(seq: number, text = `m${seq}`): NormalizedMessage {
  return {
    groupId: 'g-1',
    seq,
    msgId: `${seq}_1`,
    senderId: 'm_1',
    msgType: 'text',
    text,
    eventTime: 1700000000000 + seq,
    raw: { MsgSeq: seq },
  };
}

/** 内存版存储端口：按 tenant+group+seq 幂等。 */
function makeStore(seed: NormalizedMessage[] = []): ArchiveWritePort & { rows: NormalizedMessage[] } {
  const rows: NormalizedMessage[] = [...seed];
  const key = (m: NormalizedMessage) => `${m.groupId}:${m.seq}`;
  return {
    rows,
    async maxSeq(_tenant, groupId) {
      const list = rows.filter((r) => r.groupId === groupId).map((r) => r.seq);
      return list.length === 0 ? 0 : Math.max(...list);
    },
    async listSeqs(_tenant, groupId) {
      return rows
        .filter((r) => r.groupId === groupId)
        .map((r) => r.seq)
        .sort((a, b) => a - b);
    },
    async insertMany(_tenant, messages) {
      let inserted = 0;
      let duplicates = 0;
      for (const m of messages) {
        if (rows.some((r) => key(r) === key(m))) {
          duplicates += 1;
        } else {
          rows.push(m);
          inserted += 1;
        }
      }
      return { inserted, duplicates };
    },
  };
}

/** 假上游：把 pages 里的消息按 lastSeq 过滤后返回。 */
function makePull(pages: NormalizedMessage[][], opts: { pageSize?: number } = {}): MessagePullPort {
  const all = pages.flat();
  const pageSize = opts.pageSize ?? 50;
  return {
    async fetchRecent(_groupId, lastSeq, count) {
      const fresh = all.filter((m) => m.seq > lastSeq).sort((a, b) => a.seq - b.seq);
      const page = fresh.slice(0, Math.min(count, pageSize));
      const last = page.length > 0 ? Math.max(...page.map((m) => m.seq)) : lastSeq;
      return { messages: page, lastSeq: last, hasMore: fresh.length > page.length };
    },
  };
}

describe('findGaps', () => {
  it('找出连续缺失段', () => {
    expect(findGaps([])).toEqual([]);
    expect(findGaps([1, 2, 3])).toEqual([]);
    expect(findGaps([1, 4, 5, 9])).toEqual([
      { from: 2, to: 3 },
      { from: 6, to: 8 },
    ]);
  });
});

describe('runArchivePull', () => {
  it('首次拉取分页落库，重复执行幂等', async () => {
    const store = makeStore();
    const pull = makePull([[msg(1), msg(2), msg(3)], [msg(4)]]);

    const first = await runArchivePull({ pull, store }, { tenantId: TENANT, groupIds: ['g-1'], pageSize: 3 });
    expect(first.totalInserted).toBe(4);
    expect(first.groups[0]?.lastSeq).toBe(4);
    expect(first.groups[0]?.unresolved).toBe(0);

    const second = await runArchivePull({ pull, store }, { tenantId: TENANT, groupIds: ['g-1'], pageSize: 3 });
    expect(second.totalInserted).toBe(0);
    expect(second.groups[0]?.duplicates).toBe(0);
    expect(store.rows).toHaveLength(4);
  });

  it('从已有最大 SEQ 续拉，不重复写历史', async () => {
    const store = makeStore([msg(1), msg(2)]);
    const pull = makePull([[], [msg(3)], [msg(4)]]);

    const res = await runArchivePull({ pull, store }, { tenantId: TENANT, groupIds: ['g-1'] });
    expect(res.totalInserted).toBe(2);
    expect(store.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
  });

  it('发现中间缺口时补拉一次并清零未解决数', async () => {
    // 已有 1,2,4 —— 缺 3；上游全量里有 3
    const store = makeStore([msg(1), msg(2), msg(4)]);
    const pull = makePull([[msg(1), msg(2), msg(3), msg(4)]]);

    const res = await runArchivePull({ pull, store }, { tenantId: TENANT, groupIds: ['g-1'] });
    const g = res.groups[0]!;
    expect(g.repairedGaps).toBe(1);
    expect(g.unresolved).toBe(0);
    expect(store.rows.map((r) => r.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  it('补不回来的缺口如实报告，不假装完整', async () => {
    const store = makeStore([msg(1), msg(2), msg(5)]);
    const pull = makePull([[msg(1), msg(2), msg(5)]]); // 上游也没有 3、4

    const res = await runArchivePull({ pull, store }, { tenantId: TENANT, groupIds: ['g-1'] });
    expect(res.groups[0]?.unresolved).toBe(2);
  });

  it('参数非法直接抛错', async () => {
    const store = makeStore();
    const pull = makePull([[]]);
    await expect(runArchivePull({ pull, store }, { tenantId: '', groupIds: ['g'] })).rejects.toThrow(/tenantId/);
    await expect(runArchivePull({ pull, store }, { tenantId: TENANT, groupIds: [] })).rejects.toThrow(/groupIds/);
    await expect(
      runArchivePull({ pull, store }, { tenantId: TENANT, groupIds: ['g'], pageSize: 0 }),
    ).rejects.toThrow(/pageSize/);
  });
});
