import { describe, expect, it } from 'vitest';
import { ensureMultiDeviceSchema, PgMultiDeviceStore } from './pg-store.js';
import type { SqlPool } from '../archive/store/sql.js';

interface Call {
  text: string;
  params?: readonly unknown[];
}

function fakePool(rowsQueue: Array<Array<Record<string, unknown>>> = []) {
  const calls: Call[] = [];
  const pool: SqlPool = {
    async query(text: string, params?: readonly unknown[]) {
      calls.push({ text, ...(params !== undefined ? { params } : {}) });
      return { rows: rowsQueue.shift() ?? [], rowCount: null };
    },
  };
  return { pool, calls };
}

describe('多端同步 PG 存储', () => {
  it('ensureMultiDeviceSchema 建 4 张表 + 1 个索引（幂等 DDL）', async () => {
    const { pool, calls } = fakePool();
    await ensureMultiDeviceSchema(pool);
    expect(calls).toHaveLength(5);
    const all = calls.map((c) => c.text).join('\n');
    for (const table of [
      'im_sync_device',
      'im_sync_device_owner',
      'im_sync_read_cursor',
      'im_sync_group_event',
    ]) {
      expect(all).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(all).toContain('CREATE INDEX IF NOT EXISTS im_sync_group_event_seq_idx');
  });

  it('findDeviceOwner 返回归属账号或 null', async () => {
    const owner = fakePool([[{ account_id: 'u1' }]]);
    const store1 = new PgMultiDeviceStore(owner.pool, 'tenant-1');
    expect(await store1.findDeviceOwner('dev-1')).toBe('u1');
    expect(owner.calls[0]?.params).toEqual(['tenant-1', 'dev-1']);

    const none = fakePool([[]]);
    expect(await new PgMultiDeviceStore(none.pool, 'tenant-1').findDeviceOwner('dev-x')).toBeNull();
  });

  it('putDevice 写入设备并登记归属（ON CONFLICT 幂等）', async () => {
    const { pool, calls } = fakePool([[], []]);
    const store = new PgMultiDeviceStore(pool, 'tenant-1');
    await store.putDevice({ accountId: 'u1', deviceId: 'dev-1', registeredAt: 100, lastSeenAt: 200 });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.text).toContain('INSERT INTO im_sync_device');
    expect(calls[0]?.params).toEqual(['tenant-1', 'u1', 'dev-1', 100, 200]);
    expect(calls[1]?.text).toContain('INSERT INTO im_sync_device_owner');
    expect(calls[1]?.params).toEqual(['tenant-1', 'dev-1', 'u1']);
  });

  it('getReadCursor 解析 text 形式的 BIGINT，无记录返回 0', async () => {
    const found = fakePool([[{ read_seq: '12' }]]);
    expect(await new PgMultiDeviceStore(found.pool, 't1').getReadCursor('u1', 'g-1')).toBe(12);
    const empty = fakePool([[]]);
    expect(await new PgMultiDeviceStore(empty.pool, 't1').getReadCursor('u1', 'g-1')).toBe(0);
  });

  it('setReadCursor 只单调前进（UPDATE ... WHERE read_seq < EXCLUDED.read_seq）', async () => {
    const { pool, calls } = fakePool();
    await new PgMultiDeviceStore(pool, 't1').setReadCursor('u1', 'g-1', 7, 999);
    expect(calls[0]?.text).toContain('im_sync_read_cursor.read_seq < EXCLUDED.read_seq');
    expect(calls[0]?.params).toEqual(['t1', 'g-1', 'u1', 7, 999]);
  });

  it('insertGroupEvent 按 RETURNING 行数判定是否新插入', async () => {
    const fresh = fakePool([[{ event_id: 'evt-1' }]]);
    const r1 = await new PgMultiDeviceStore(fresh.pool, 't1').insertGroupEvent({
      eventId: 'evt-1',
      type: 'group.member.added',
      groupId: 'g-1',
      seq: 3,
      memberAccount: 'm_1002',
      timestamp: 123,
    });
    expect(r1).toBe(true);
    expect(fresh.calls[0]?.text).toContain('ON CONFLICT (tenant_id, group_id, event_id) DO NOTHING');

    const dup = fakePool([[]]);
    const r2 = await new PgMultiDeviceStore(dup.pool, 't1').insertGroupEvent({
      eventId: 'evt-1',
      type: 'group.member.added',
      groupId: 'g-1',
      seq: 3,
      memberAccount: 'm_1002',
      timestamp: 123,
    });
    expect(r2).toBe(false);
  });

  it('listGroupEvents 按 seq 过滤并映射事件结构', async () => {
    const { pool, calls } = fakePool([
      [
        {
          event_id: 'evt-2',
          group_id: 'g-1',
          seq: '5',
          type: 'group.member.removed',
          member_account: 'm_1002',
          occurred_at: '1700000005000',
        },
      ],
    ]);
    const events = await new PgMultiDeviceStore(pool, 't1').listGroupEvents('g-1', 3, 500);
    expect(calls[0]?.params).toEqual(['t1', 'g-1', 3, 500]);
    expect(events).toEqual([
      {
        eventId: 'evt-2',
        type: 'group.member.removed',
        groupId: 'g-1',
        seq: 5,
        memberAccount: 'm_1002',
        timestamp: 1700000005000,
      },
    ]);
  });
});
