/**
 * core-pg.test.ts —— outbox / idempotency / 回执的落库门禁（core-01）。
 *
 * 三件各有一个「静默错」要防：
 *   · outbox：重复入队 → 同一事件被发两次（靠 (tenant_id, idempotency_key) 唯一拦住）
 *   · listReady：把未到期的或已发布的也算进来 → 提前投递 / 重复投递
 *   · 回执：状态推进新建一行 → 同一回执分裂成多条，对账时对不上
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createPgOutboxStore } from './outbox-pg.js';
import { createPgIdempotencyStore } from './idempotency-pg.js';
import { createPgReceiptStore } from './receipt-pg.js';
import type { OutboxEvent } from '../core/outbox.js';
import type { IdempotencyRecord } from '../core/idempotency.js';
import type { Receipt } from '../core/receipt.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[core-pg.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT = '22222222-2222-4222-8222-222222222222';
const P = 'core-test'; // 本测试所有 id 前缀，便于清理
const NOW = new Date('2025-05-01T00:00:00.000Z');
const iso = (d: Date) => d.toISOString();

let pool: Pool;
const deps = () => ({ pool, tenantId: TENANT, now: () => NOW });

function makeEvent(over: Partial<OutboxEvent> = {}): OutboxEvent {
  return {
    id: `${P}-evt-1`,
    aggregateType: 'quality.inspection',
    aggregateId: 'INSP-1',
    eventType: 'inspection.opened',
    payload: { a: 1 } as unknown as OutboxEvent['payload'],
    status: 'pending',
    idempotencyKey: `${P}-key-1`,
    attempts: 0,
    availableAt: iso(new Date('2025-04-30T00:00:00.000Z')),
    createdAt: iso(NOW),
    updatedAt: iso(NOW),
    ...over,
  };
}

describe('core-pg（真库）', () => {
  beforeAll(() => { pool = new Pool({ connectionString: DB_URL, max: 4 }); });
  afterAll(async () => {
    if (pool) {
      await pool.query(`delete from outbox_data where tenant_id=$1 and id like $2`, [TENANT, `${P}%`]);
      await pool.query(`delete from idempotency_data where tenant_id=$1 and key like $2`, [TENANT, `${P}%`]);
      await pool.query(`delete from receipts_data where tenant_id=$1 and id like $2`, [TENANT, `${P}%`]);
      await pool.end();
    }
  });
  beforeEach(async () => {
    await pool.query(`delete from outbox_data where tenant_id=$1 and id like $2`, [TENANT, `${P}%`]);
    await pool.query(`delete from idempotency_data where tenant_id=$1 and key like $2`, [TENANT, `${P}%`]);
    await pool.query(`delete from receipts_data where tenant_id=$1 and id like $2`, [TENANT, `${P}%`]);
  });

  describe('OutboxStore', () => {
    it('insert → get 往返', async () => {
      const store = createPgOutboxStore(deps());
      await store.insert(makeEvent());
      const back = await store.get(`${P}-evt-1`);
      expect(back?.eventType).toBe('inspection.opened');
      expect(back?.payload).toEqual({ a: 1 });
      expect(back?.attempts).toBe(0);
    });

    it('重复幂等键入队 → OUTBOX_DUPLICATE（不重复发事件）', async () => {
      const store = createPgOutboxStore(deps());
      await store.insert(makeEvent());
      await expect(store.insert(makeEvent({ id: `${P}-evt-2` })))
        .rejects.toMatchObject({ code: 'OUTBOX_DUPLICATE' });
    });

    it('listReady 只取 pending 且到期的，published / 未到期都不算', async () => {
      const store = createPgOutboxStore(deps());
      await store.insert(makeEvent({ id: `${P}-due`, idempotencyKey: `${P}-k-due` }));
      await store.insert(makeEvent({
        id: `${P}-future`, idempotencyKey: `${P}-k-future`,
        availableAt: iso(new Date('2025-06-01T00:00:00.000Z')),
      }));
      await store.insert(makeEvent({ id: `${P}-done`, idempotencyKey: `${P}-k-done`, status: 'published' }));

      const ready = await store.listReady(iso(NOW), 10);
      expect(ready.map((e) => e.id)).toEqual([`${P}-due`]);
    });

    it('update 推进状态与尝试次数后，不再出现在 listReady', async () => {
      const store = createPgOutboxStore(deps());
      await store.insert(makeEvent({ id: `${P}-upd`, idempotencyKey: `${P}-k-upd` }));
      const e = (await store.get(`${P}-upd`))!;
      await store.update({ ...e, status: 'processing', attempts: 1, updatedAt: iso(NOW) });

      const back = await store.get(`${P}-upd`);
      expect(back?.status).toBe('processing');
      expect(back?.attempts).toBe(1);
      expect((await store.listReady(iso(NOW), 10)).map((x) => x.id)).not.toContain(`${P}-upd`);
    });

    it('findByAggregate 按聚合返回，all 返回全部', async () => {
      const store = createPgOutboxStore(deps());
      await store.insert(makeEvent({ id: `${P}-a1`, idempotencyKey: `${P}-k-a1` }));
      await store.insert(makeEvent({ id: `${P}-a2`, idempotencyKey: `${P}-k-a2`, aggregateId: 'INSP-2' }));

      expect((await store.findByAggregate('quality.inspection', 'INSP-1')).map((e) => e.id))
        .toEqual([`${P}-a1`]);
      expect((await store.all()).length).toBe(2);
    });
  });

  describe('IdempotencyStore', () => {
    const record = (over: Partial<IdempotencyRecord> = {}): IdempotencyRecord => ({
      key: `${P}-idem-1`,
      apiId: 'quality.openInspection',
      requestHash: 'h'.repeat(64),
      status: 'in_progress',
      createdAt: iso(NOW),
      updatedAt: iso(NOW),
      expiresAt: iso(new Date('2025-05-02T00:00:00.000Z')),
      ...over,
    });

    it('set → get 往返（含 result）', async () => {
      const store = createPgIdempotencyStore(deps());
      await store.set(record());
      expect((await store.get(`${P}-idem-1`))?.status).toBe('in_progress');

      await store.set(record({ status: 'completed', result: { ok: true } as never }));
      const back = await store.get(`${P}-idem-1`);
      expect(back?.status).toBe('completed');
      expect(back?.result).toEqual({ ok: true });
      expect(back?.createdAt).toBe(iso(NOW)); // 创建时间不被推进改写
    });

    it('delete 后读不到', async () => {
      const store = createPgIdempotencyStore(deps());
      await store.set(record());
      await store.delete(`${P}-idem-1`);
      expect(await store.get(`${P}-idem-1`)).toBeUndefined();
    });
  });

  describe('回执', () => {
    const receipt = (over: Partial<Receipt> = {}): Receipt => ({
      receiptId: `${P}-rcpt-1`,
      apiId: 'quality.openInspection',
      idempotencyKey: `${P}-idem-1`,
      requestHash: 'h'.repeat(64),
      status: 'accepted',
      createdAt: iso(NOW),
      updatedAt: iso(NOW),
      ...over,
    });

    it('save → findById / findByIdempotencyKey', async () => {
      const store = createPgReceiptStore(deps());
      await store.save(receipt());
      expect((await store.findById(`${P}-rcpt-1`))?.status).toBe('accepted');
      expect((await store.findByIdempotencyKey('quality.openInspection', `${P}-idem-1`))?.receiptId)
        .toBe(`${P}-rcpt-1`);
    });

    it('状态推进不分裂成多条（upsert 同一行）', async () => {
      const store = createPgReceiptStore(deps());
      await store.save(receipt());
      await store.save(receipt({
        status: 'completed',
        result: { inspectionId: 'I-1' } as never,
        updatedAt: iso(new Date('2025-05-01T01:00:00.000Z')),
      }));

      const list = await store.listByApi('quality.openInspection');
      expect(list.filter((r) => r.receiptId === `${P}-rcpt-1`)).toHaveLength(1);
      const one = await store.findById(`${P}-rcpt-1`);
      expect(one?.status).toBe('completed');
      expect(one?.result).toEqual({ inspectionId: 'I-1' });
      expect(one?.updatedAt).toBe(iso(new Date('2025-05-01T01:00:00.000Z')));
    });
  });
});
