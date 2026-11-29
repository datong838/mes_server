/**
 * conversations.page.ts —— M4-c：协作会话（列表 + 消息流 + 发消息）。
 *
 * 前端：W 端 `collaborationConversationWorkspace`
 *   GET  /api/tnet/conversations                      → {items: ConversationSummary[]}
 *   GET  /api/tnet/conversations/{id}/messages        → {items: ConversationMessage[]}
 *   POST /api/tnet/conversations/{id}/messages        → {message: ConversationMessage}
 *
 * 这是「聊天框」的后端落点：页面要能真读会话、真拉消息、真发消息并落库。
 * 带路径参数的键形如 `conversations/{}/messages`，由 router 的模式键解析命中
 * （2026-11-29 补：page 表原先只做精确匹配，这类端点注册了也命中不到）。
 *
 * 注意：这是**站内消息**（MES 自身的协作会话）。若后续接腾讯 IM，需要把
 * 会话/消息 ID 与 IM 的 conversationID/msgID 做映射，见 tasknet/M4-云端联调手册.md。
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_CONVERSATION = 'conversation';
export const KIND_CONVERSATION_MESSAGE = 'conversationMessage';
export const KIND_IDEM_MESSAGE = 'idempotency:page.conversations.send';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const CONVERSATIONS_PAGES: PageRouteDef[] = [
  { path: 'conversations', method: 'GET', kind: 'query' },
  { path: 'conversations/{}/messages', method: 'GET', kind: 'query' },
  { path: 'conversations/{}/messages', method: 'POST', kind: 'command' },
];

interface ConversationDoc {
  id: string;
  title: string;
  participantCount: number;
  lastMessageAt: string;
  unreadCount: number;
}

interface MessageDoc {
  id: string;
  conversationId: string;
  authorId: string;
  authorName: string;
  content: string;
  createdAt: string;
}

export const MAX_CONTENT_LENGTH = 2000;

/** 从 `conversations/<id>/messages` 里取会话 ID（router 传的是实际路径）。 */
function conversationIdFrom(path: string | undefined): string {
  const m = /^conversations\/([^/]+)\/messages$/.exec(path ?? '');
  return m?.[1] ?? '';
}

export function createConversationsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET conversations', async () => {
    const res = await readList<ConversationDoc>({
      pool, kind: KIND_CONVERSATION, filters: [], page: 1, pageSize: 200, withPaging: false,
    });
    const items = [...res.items].sort((a, b) => String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
    return { items };
  });

  routes.set('GET conversations/{}/messages', async (input) => {
    const boxed = asPageInput(input) as { path?: string; params?: Record<string, string> };
    const conversationId = boxed.params?.id ?? conversationIdFrom(boxed.path);
    if (!conversationId) throw pageFail('INVALID_CONVERSATION_ID', '会话 ID 不能为空');
    const res = await readList<MessageDoc>({
      pool, kind: KIND_CONVERSATION_MESSAGE,
      filters: [['conversationId', conversationId]],
      page: 1, pageSize: 200, withPaging: false,
    });
    const items = [...res.items].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return { items };
  });

  routes.set('POST conversations/{}/messages', async (input) => {
    const boxed = asPageInput(input) as {
      path?: string; params?: Record<string, string>; body?: unknown; headers?: Record<string, string | undefined>;
    };
    const conversationId = boxed.params?.id ?? conversationIdFrom(boxed.path);
    if (!conversationId) throw pageFail('INVALID_CONVERSATION_ID', '会话 ID 不能为空');

    const b = (boxed.body ?? {}) as Record<string, unknown>;
    const content = str(b.content)?.trim();
    const authorId = str(b.authorId);
    if (!content) throw pageFail('EMPTY_CONTENT', '消息内容不能为空');
    if (content.length > MAX_CONTENT_LENGTH) {
      throw pageFail('CONTENT_TOO_LONG', `消息内容不能超过 ${MAX_CONTENT_LENGTH} 字符`);
    }
    if (!authorId) throw pageFail('INVALID_ARGUMENT', 'authorId 不能为空');
    const authorName = str(b.authorName) ?? authorId;

    const idemKey = str(boxed.headers?.['idempotency-key']);
    const s = storeOf(pool);
    if (idemKey !== undefined) {
      const idem = await s.get<{ response: MessageDoc }>(KIND_IDEM_MESSAGE, idemKey);
      if (idem !== undefined) return { message: idem.doc.response, replayed: true };
    }

    const now = new Date().toISOString();
    const msg: MessageDoc = {
      id: `MSG-${randomUUID()}`, conversationId, authorId, authorName, content, createdAt: now,
    };
    await s.insert(KIND_CONVERSATION_MESSAGE, msg.id, msg);

    // 会话摘要随消息推进：lastMessageAt = 最新消息时间；会话不存在时补一条（首条消息即建会话）
    const conv = await s.get<ConversationDoc>(KIND_CONVERSATION, conversationId);
    if (conv === undefined) {
      await s.put<ConversationDoc>(KIND_CONVERSATION, conversationId, {
        id: conversationId, title: conversationId, participantCount: 1,
        lastMessageAt: now, unreadCount: 0,
      });
    } else {
      await s.put<ConversationDoc>(KIND_CONVERSATION, conversationId, {
        ...conv.doc, lastMessageAt: now,
      });
    }

    if (idemKey !== undefined) await s.put(KIND_IDEM_MESSAGE, idemKey, { response: msg });
    return { message: msg, replayed: false };
  });

  return routes;
}
