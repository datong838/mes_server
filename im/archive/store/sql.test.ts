import { describe, expect, it } from 'vitest';
import { ensureArchiveSchema, partitionName, PgArchiveStore, type SqlPool, type SqlResult } from './sql.js';

interface Call {
  text: string;
  params: readonly unknown[];
}

/** 假连接池：记录 SQL，按前缀返回预设结果。 */
function makePool(handler?: (call: Call) => SqlResult | undefined): SqlPool & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async query(text: string, params: readonly unknown[] = []): Promise<SqlResult> {
      const call = { text, params };
      calls.push(call);
      const custom = handler?.(call);
      if (custom !== undefined) return custom;
      return { rows: [], rowCount: 0 };
    },
  };
}

describe('partitionName', () => {
  it('UUID 租户转成合法分区名', () => {
    expect(partitionName('11111111-1111-4111-8111-111111111111')).toBe(
      'im_archive_message_t_11111111_1111_4111_8111_111111111111',
    );
  });

  it('拒绝含非法字符的租户（防拼接注入）', () => {
    expect(() => partitionName("t1'; DROP TABLE x; --")).toThrow(/非法字符/);
    expect(() => partitionName('')).toThrow(/非法字符/);
  });
});

describe('ensureArchiveSchema', () => {
  it('先建主表与索引，再建租户分区（幂等）', async () => {
    const pool = makePool();
    await ensureArchiveSchema(pool, '11111111-1111-4111-8111-111111111111');

    expect(pool.calls).toHaveLength(4);
    expect(pool.calls[0]?.text).toContain('CREATE TABLE IF NOT EXISTS im_archive_message');
    expect(pool.calls[1]?.text).toContain('im_archive_message_group_seq_idx');
    expect(pool.calls[2]?.text).toContain('im_archive_message_msg_id_idx');
    expect(pool.calls[3]?.text).toContain('PARTITION OF im_archive_message');
    expect(pool.calls[3]?.text).toContain("FOR VALUES IN ('11111111-1111-4111-8111-111111111111')");
  });

  it('并发建分区（already exists）视为成功', async () => {
    const pool = makePool((call) => {
      if (call.text.includes('PARTITION OF')) {
        throw new Error('relation "im_archive_message_t_x" already exists');
      }
      return undefined;
    });
    await expect(ensureArchiveSchema(pool, 'x')).resolves.toBeUndefined();
  });

  it('其它建表错误照常抛出', async () => {
    const pool = makePool((call) => {
      if (call.text.includes('PARTITION OF')) throw new Error('permission denied');
      return undefined;
    });
    await expect(ensureArchiveSchema(pool, 'x')).rejects.toThrow(/permission denied/);
  });
});

describe('PgArchiveStore', () => {
  const store = (pool: SqlPool): PgArchiveStore => new PgArchiveStore(pool, '1600175729');

  it('maxSeq 解析字符串形式的 bigint', async () => {
    const pool = makePool((call) =>
      call.text.includes('MAX(seq)') ? { rows: [{ max_seq: '42' }], rowCount: 1 } : undefined,
    );
    expect(await store(pool).maxSeq('t1', 'g1')).toBe(42);
  });

  it('maxSeq 空表返回 0', async () => {
    const pool = makePool((call) =>
      call.text.includes('MAX(seq)') ? { rows: [{ max_seq: '0' }], rowCount: 1 } : undefined,
    );
    expect(await store(pool).maxSeq('t1', 'g1')).toBe(0);
  });

  it('insertMany 按 10 个占位/行拼参数，并按 RETURNING 计新增', async () => {
    const pool = makePool((call) => {
      if (call.text.includes('INSERT INTO im_archive_message')) {
        return { rows: [{ seq: '1' }], rowCount: 1 };
      }
      return undefined;
    });

    const result = await store(pool).insertMany('t1', [
      { groupId: 'g1', seq: 1, msgId: '1_1', senderId: 'm_1', msgType: 'text', text: 'a', eventTime: 1, raw: { a: 1 } },
      { groupId: 'g1', seq: 2, msgId: '2_1', senderId: 'm_1', msgType: 'text', text: 'b', eventTime: 2, raw: {} },
    ]);

    expect(result).toEqual({ inserted: 1, duplicates: 1 });
    const insert = pool.calls.find((c) => c.text.includes('INSERT INTO'))!;
    expect(insert.params).toHaveLength(20);
    expect(insert.text).toContain('ON CONFLICT DO NOTHING');
    // payload 走 JSONB，且显式带上归一化文本（扫描依赖 payload->>'text'）
    expect(insert.params[7]).toBe(JSON.stringify({ a: 1, text: 'a' }));
  });

  it('listByGroup 映射成扫描用的消息结构', async () => {
    const pool = makePool((call) =>
      call.text.includes('payload->>')
        ? {
            rows: [
              {
                msg_id: 'm-1',
                group_id: 'g1',
                sender_id: 'm_1',
                msg_type: 'text',
                seq: '3',
                text: '内部报价',
                event_time: '1700000000000',
              },
            ],
            rowCount: 1,
          }
        : undefined,
    );

    const rows = await store(pool).listByGroup('t1', 'g1', 10);
    expect(rows[0]).toMatchObject({
      messageId: 'm-1',
      conversationId: 'g1',
      senderId: 'm_1',
      text: '内部报价',
      seq: 3,
    });
    expect(rows[0]?.createdAt).toBe(new Date(1700000000000).toISOString());
  });

  it('asMessageSource 只出文本与元数据，不带 payload', async () => {
    const pool = makePool((call) => {
      if (call.text.includes('payment') || call.text.includes('payload->>')) {
        return {
          rows: [
            {
              msg_id: 'm-1',
              group_id: 'g1',
              sender_id: 'm_1',
              msg_type: 'text',
              seq: '1',
              text: 'hi',
              event_time: '1700000000000',
            },
          ],
          rowCount: 1,
        };
      }
      if (call.text.includes('DISTINCT group_id')) {
        return { rows: [{ group_id: 'g1' }], rowCount: 1 };
      }
      return undefined;
    });

    const source = store(pool).asMessageSource('t1');
    const messages = await source.listArchivedMessages({ limit: 10, offset: 0 });
    expect(messages).toHaveLength(1);
    expect(Object.keys(messages[0]!).sort()).toEqual([
      'conversationId',
      'createdAt',
      'messageId',
      'senderId',
      'text',
    ]);
  });
});
