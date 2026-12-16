/**
 * multidevice/archive-source.ts —— 把归档库（PgArchiveStore）适配为多端同步的消息源。
 *
 * 多端 resume 只返回归一化安全字段（不暴露 raw/payload），与 /api/im/messages 同口径。
 */
import type { PgArchiveStore } from '../archive/store/sql.js';
import type { SyncMessageSource } from './service.js';
import type { SyncMessage } from './types.js';

export function createArchiveSyncSource(store: PgArchiveStore, tenantId: string): SyncMessageSource {
  return {
    async listAfter(
      conversationId: string,
      afterSeq: number,
      limit: number,
    ): Promise<{ messages: SyncMessage[]; hasMore: boolean; earliestSeq: number | null }> {
      // 多取 1 条用于判断 hasMore
      const rows = await store.listAfterSeq(tenantId, conversationId, afterSeq, limit + 1);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const messages: SyncMessage[] = page.map((row) => ({
        conversationId,
        seq: row.seq,
        msgId: row.msgId,
        senderId: row.senderId,
        msgType: row.msgType,
        text: row.text,
        eventTime: row.eventTime,
      }));
      const earliest = await store.minSeq(tenantId, conversationId);
      return {
        messages,
        hasMore,
        earliestSeq: earliest > 0 ? earliest : null,
      };
    },
  };
}
