import { afterEach, describe, expect, it } from 'vitest';
import { setHttpTransport } from '../poll/fetch.js';
import { fetchGroupMessages } from '../poll/messages.js';
import { runArchivePull, type ArchiveWritePort } from './pump.js';
import { loadLexicon, runScan, type ArchivedMessage } from '../filter/scan.js';
import type { NormalizedMessage } from '../poll/messages.js';

/**
 * 存档链路联调（内存版）：
 *   REST 拉取 → 落库（幂等）→ 缺口对账 → 读回归档源 → 事后扫描出告警
 *
 * 用假传输替代腾讯云，其余全部走真实实现；等 SecretKey 就绪后，
 * 同一路径换成真 transport 即可（routes.ts /archive/pull → /scan）。
 */

const TENANT = '11111111-1111-4111-8111-111111111111';

function makeReply(msgs: unknown[]): { statusCode: number; body: string } {
  return {
    statusCode: 200,
    body: JSON.stringify({ ActionStatus: 'OK', ErrorCode: 0, ErrorInfo: '', GroupId: 'g-1', MsgList: msgs }),
  };
}

function textMsg(seq: number, from: string, text: string, time = 1700000000 + seq): Record<string, unknown> {
  return {
    From_Account: from,
    MsgSeq: seq,
    MsgRandom: seq * 7,
    MsgTime: time,
    MsgType: 'TIMTextElem',
    MsgBody: [{ MsgType: 'TIMTextElem', MsgContent: { Text: text } }],
  };
}

function makeMemoryStore(): ArchiveWritePort & { rows: NormalizedMessage[] } {
  const rows: NormalizedMessage[] = [];
  return {
    rows,
    async maxSeq(_t, groupId) {
      const list = rows.filter((r) => r.groupId === groupId).map((r) => r.seq);
      return list.length === 0 ? 0 : Math.max(...list);
    },
    async listSeqs(_t, groupId) {
      return rows.filter((r) => r.groupId === groupId).map((r) => r.seq).sort((a, b) => a - b);
    },
    async insertMany(_t, messages) {
      let inserted = 0;
      let duplicates = 0;
      for (const m of messages) {
        if (rows.some((r) => r.groupId === m.groupId && r.seq === m.seq)) duplicates += 1;
        else {
          rows.push(m);
          inserted += 1;
        }
      }
      return { inserted, duplicates };
    },
  };
}

afterEach(() => {
  setHttpTransport(null);
});

describe('存档链路联调', () => {
  it('拉取 → 落库 → 对账 → 扫描，全链路贯通', async () => {
    // 上游两页：第一页 3 条（含 1 条违规），第二页 1 条
    let call = 0;
    setHttpTransport(async () => {
      call += 1;
      if (call === 1) {
        return makeReply([
          textMsg(1, 'm_1001', '今天天气不错'),
          textMsg(2, 'm_1002', '内部报价单别外传'),
          textMsg(3, 'agent_qa_assistant', '已收到，稍后确认'),
        ]);
      }
      if (call === 2) return makeReply([textMsg(4, 'm_1001', '好的')]);
      return makeReply([]);
    });

    const store = makeMemoryStore();
    const summary = await runArchivePull(
      {
        pull: {
          fetchRecent: async (groupId, lastSeq, count) => {
            const r = await fetchGroupMessages(
              { sdkAppId: 1600175729, secretKey: 'test-secret-key', adminIdentifier: 'administrator' },
              groupId,
              { lastSeq, count },
            );
            return { messages: r.messages, lastSeq: r.lastSeq, hasMore: r.hasMore };
          },
        },
        store,
      },
      { tenantId: TENANT, groupIds: ['g-1'], pageSize: 3 },
    );

    expect(summary.totalInserted).toBe(4);
    expect(summary.groups[0]?.unresolved).toBe(0);
    expect(store.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);

    // 读回归档源（只暴露文本与元数据）
    const archived: ArchivedMessage[] = store.rows.map((r) => ({
      messageId: r.msgId,
      conversationId: r.groupId,
      senderId: r.senderId,
      text: r.text,
      createdAt: new Date(r.eventTime).toISOString(),
    }));

    const alerts: string[] = [];
    const result = await runScan(
      {
        source: { listArchivedMessages: async () => archived },
        sink: { emit: async (a) => void alerts.push(a.groupId) },
        lexicon: loadLexicon(),
        now: () => new Date('2026-12-07T00:00:00.000Z'),
      },
      { conversationId: 'g-1', limit: 100 },
    );

    expect(result.scanned).toBe(4);
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]?.groupId).toBe('cost-quote-leak');
    expect(result.alerts[0]?.matchedTerms).toContain('内部报价');
    expect(alerts).toEqual(['cost-quote-leak']);

    // 重复跑：幂等，不重复落库、不重复告警
    call = 0;
    const again = await runArchivePull(
      {
        pull: {
          fetchRecent: async (groupId, lastSeq, count) => {
            const r = await fetchGroupMessages(
              { sdkAppId: 1600175729, secretKey: 'test-secret-key', adminIdentifier: 'administrator' },
              groupId,
              { lastSeq, count },
            );
            return { messages: r.messages, lastSeq: r.lastSeq, hasMore: r.hasMore };
          },
        },
        store,
      },
      { tenantId: TENANT, groupIds: ['g-1'], pageSize: 3 },
    );
    expect(again.totalInserted).toBe(0);
    expect(store.rows).toHaveLength(4);

    const second = await runScan(
      {
        source: { listArchivedMessages: async () => archived },
        sink: { emit: async () => {} },
        lexicon: loadLexicon(),
      },
      { conversationId: 'g-1', limit: 100 },
    );
    expect(second.alerts.map((a) => a.alertId)).toEqual(result.alerts.map((a) => a.alertId));
  });
});
