/**
 * conversations.page.test.ts —— 协作会话三端点（真库）。
 *
 * 这是"聊天框"的数据面：页面要能真读会话、真拉消息、真发消息并落库。
 * 同时覆盖 page 层的**路径参数**（`conversations/{}/messages`）：
 * handler 从 server 注入的 `params.id` 取会话 ID，不自己截字符串。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { withRequestContext } from '../http/request-context.js';
import {
  CONVERSATIONS_PAGES, KIND_CONVERSATION, KIND_CONVERSATION_MESSAGE, KIND_IDEM_MESSAGE,
  createConversationsHandlers,
} from './conversations.page.js';

const DB = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const TENANT = '55555555-5555-4555-8555-555555555555';
const OTHER = '66666666-6666-4666-8666-666666666666';

let pool: Pool;

beforeAll(async () => {
  pool = new Pool({ connectionString: DB, max: 4 });
  for (const [id, label] of [[TENANT, 'conv'], [OTHER, 'conv-other']] as const) {
    await pool.query(
      `insert into auth.tenant (tenant_id, name, status) values ($1,$2,'active')
       on conflict (tenant_id) do nothing`,
      [id, label],
    );
  }
});

afterAll(async () => {
  await pool.query('delete from records_data where tenant_id = any($1)', [[TENANT, OTHER]]);
  await pool.query('delete from auth.tenant where tenant_id = any($1)', [[TENANT, OTHER]]);
  await pool.end();
});

beforeEach(async () => {
  await pool.query('delete from records_data where tenant_id = any($1)', [[TENANT, OTHER]]);
});

function asTenant<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContext({ credentialId: 'test-cred', tenantId: TENANT }, fn) as Promise<T>;
}

const routes = (): ReturnType<typeof createConversationsHandlers> => createConversationsHandlers(pool);

describe('路由声明', () => {
  it('三条路由：列表 + 消息读 + 消息写，路径参数用 {} 模式', () => {
    expect(CONVERSATIONS_PAGES).toEqual([
      { path: 'conversations', method: 'GET', kind: 'query' },
      { path: 'conversations/{}/messages', method: 'GET', kind: 'query' },
      { path: 'conversations/{}/messages', method: 'POST', kind: 'command' },
    ]);
  });
});

describe('page/conversations', () => {
  it('空库 → {items:[]}（形状对齐 ConversationListResponse）', async () => {
    const res = await asTenant(() => routes().get('GET conversations')!({})) as { items: unknown[] };
    expect(res).toEqual({ items: [] });
  });

  it('发消息 → 自动建会话并推进 lastMessageAt；消息按时间升序返回', async () => {
    const r = routes();
    const first = await asTenant(() => r.get('POST conversations/{}/messages')!({
      params: { id: 'CONV-1', 0: 'CONV-1' },
      body: { authorId: 'U-1', authorName: '张三', content: '第一条' },
    })) as { message: { id: string; conversationId: string; content: string }; replayed: boolean };
    expect(first.replayed).toBe(false);
    expect(first.message.conversationId).toBe('CONV-1');
    expect(first.message.content).toBe('第一条');

    await new Promise((res) => setTimeout(res, 5));
    await asTenant(() => r.get('POST conversations/{}/messages')!({
      params: { id: 'CONV-1' },
      body: { authorId: 'U-2', authorName: '李四', content: '第二条' },
    }));

    const msgs = await asTenant(() => r.get('GET conversations/{}/messages')!({
      params: { id: 'CONV-1' },
    })) as { items: Array<{ content: string }> };
    expect(msgs.items.map((m) => m.content)).toEqual(['第一条', '第二条']);

    const convs = await asTenant(() => r.get('GET conversations')!({})) as {
      items: Array<{ id: string; lastMessageAt: string }>;
    };
    expect(convs.items).toHaveLength(1);
    expect(convs.items[0]?.id).toBe('CONV-1');
    expect(typeof convs.items[0]?.lastMessageAt).toBe('string');
  });

  it('空内容 → EMPTY_CONTENT；超 2000 字 → CONTENT_TOO_LONG；都写不进库', async () => {
    const r = routes();
    await expect(asTenant(() => r.get('POST conversations/{}/messages')!({
      params: { id: 'CONV-2' }, body: { authorId: 'U-1', content: '   ' },
    }))).rejects.toMatchObject({ code: 'EMPTY_CONTENT' });

    await expect(asTenant(() => r.get('POST conversations/{}/messages')!({
      params: { id: 'CONV-2' }, body: { authorId: 'U-1', content: 'x'.repeat(2001) },
    }))).rejects.toMatchObject({ code: 'CONTENT_TOO_LONG' });

    const n = await pool.query('select count(*)::int c from records_data where tenant_id=$1 and kind=$2', [TENANT, KIND_CONVERSATION_MESSAGE]);
    expect(n.rows[0].c).toBe(0);
  });

  it('同 Idempotency-Key 重放 → 只落一条消息', async () => {
    const r = routes();
    const input = () => ({
      params: { id: 'CONV-3' },
      headers: { 'idempotency-key': 'idem-msg-1' },
      body: { authorId: 'U-1', content: '重放测试' },
    });
    await asTenant(() => r.get('POST conversations/{}/messages')!(input()));
    const again = await asTenant(() => r.get('POST conversations/{}/messages')!(input())) as { replayed: boolean };
    expect(again.replayed).toBe(true);

    const n = await pool.query('select count(*)::int c from records_data where tenant_id=$1 and kind=$2', [TENANT, KIND_CONVERSATION_MESSAGE]);
    expect(n.rows[0].c).toBe(1);
    const idem = await pool.query('select count(*)::int c from records_data where tenant_id=$1 and kind=$2', [TENANT, KIND_IDEM_MESSAGE]);
    expect(idem.rows[0].c).toBe(1);
  });

  it('缺会话 ID → INVALID_CONVERSATION_ID', async () => {
    await expect(asTenant(() => routes().get('GET conversations/{}/messages')!({ params: {}, path: 'conversations//messages' })))
      .rejects.toMatchObject({ code: 'INVALID_CONVERSATION_ID' });
  });

  it('租户隔离：别的租户的会话与消息看不到', async () => {
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,$2,'CONV-X',$3,1,now(),now())`,
      [OTHER, KIND_CONVERSATION, JSON.stringify({
        id: 'CONV-X', title: '别家会话', participantCount: 2,
        lastMessageAt: '2026-11-01T00:00:00Z', unreadCount: 0,
      })],
    );
    const convs = await asTenant(() => routes().get('GET conversations')!({})) as { items: unknown[] };
    expect(convs.items).toEqual([]);
    const msgs = await asTenant(() => routes().get('GET conversations/{}/messages')!({ params: { id: 'CONV-X' } })) as { items: unknown[] };
    expect(msgs.items).toEqual([]);
  });
});
