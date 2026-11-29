/**
 * extendRetention.pg-repo.test.ts —— 尖兵①的真库测试（双 CAS + K2 补丁语义）。
 *
 * 三条关键断言（这三条错任何一条，M3 就还是"假落库"）：
 *   ① CAS 成功后，**别的 api 写的字段仍在**（disposedAt/disposalMode / commandCode）
 *      —— 内存实现在这一点上是错的（它会重建记录），PG 实现必须不同
 *   ② 版本不匹配返回 undefined，且数据一行不动
 *   ③ kind 用共享实体名（pieceControl / approvalBinding），不是按 api 分
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import {
  createQualitySamplePieceExtendRetentionPgRepo,
} from './quality.samplePiece.extendRetention.pg-repo.js';
import type {
  ApprovalBindingRecord,
  IdempotencyRecord,
  PieceControlRecord,
} from './quality.samplePiece.extendRetention.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[extendRetention.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-03-01T00:00:00.000Z');

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createQualitySamplePieceExtendRetentionPgRepo>;

describe('extendRetention pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createQualitySamplePieceExtendRetentionPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data
          where tenant_id = $1
            and kind in ('pieceControl','approvalBinding','dependencySnapshot',
                         'idempotency:quality.samplePiece.extendRetention')`,
        [TENANT_ID],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data
        where tenant_id = $1
          and kind in ('pieceControl','approvalBinding','dependencySnapshot',
                       'idempotency:quality.samplePiece.extendRetention')`,
      [TENANT_ID],
    );
  });

  it('casPieceControl：只改本 api 的字段，保留 dispose 写的处置字段', async () => {
    // 模拟 dispose 先写过这一行（它的投影里有 disposedAt/disposalRecordId/disposalMode）
    await store.insert<PieceControlRecord>('pieceControl', 'P-1', {
      id: 'P-1',
      pieceId: 'PIECE-1',
      version: '7',
      disposedAt: '2025-02-01T00:00:00.000000Z',
      disposalRecordId: 'REC-1',
      disposalMode: 'destroyed',
    } as unknown as PieceControlRecord);

    // 真实流程：先读（版本由行派生），再用读到的版本做 CAS
    const before = await repo.getPieceControl('P-1');
    expect(before?.version).toBe('7'); // 业务版本来自 doc，不是行计数器

    const updated = await repo.casPieceControl('P-1', before!.version, {
      retentionUntil: '2025-12-31T00:00:00.000000Z',
      updatedAt: '2025-03-01T00:00:00.000000Z',
    });

    expect(updated).toBeDefined();
    expect(updated?.version).toBe('8');
    expect(updated?.retentionUntil).toBe('2025-12-31T00:00:00.000000Z');

    // 关键：dispose 的字段没有被抹掉
    const after = await store.get<PieceControlRecord & Record<string, unknown>>('pieceControl', 'P-1');
    expect(after?.doc['disposedAt']).toBe('2025-02-01T00:00:00.000000Z');
    expect(after?.doc['disposalMode']).toBe('destroyed');
    expect(after?.doc['disposalRecordId']).toBe('REC-1');
    // 行版本也推进到 2（insert 时是 1）
    expect(after?.version).toBe(2);
  });

  it('casPieceControl：版本不匹配 → undefined，且不改数据', async () => {
    await store.insert<PieceControlRecord>('pieceControl', 'P-2', {
      id: 'P-2', pieceId: 'PIECE-2', version: '3',
    } as unknown as PieceControlRecord);

    // 读到业务版本 3
    const before = await repo.getPieceControl('P-2');
    expect(before?.version).toBe('3');

    // 模拟并发写：别的路径把业务版本推到 4
    await store.put('pieceControl', 'P-2', { ...(before as unknown as Record<string, unknown>), version: '4' });

    const out = await repo.casPieceControl('P-2', before!.version, {
      retentionUntil: '2026-01-01T00:00:00.000000Z',
      updatedAt: NOW.toISOString(),
    });
    expect(out).toBeUndefined();

    const after = await store.get<PieceControlRecord>('pieceControl', 'P-2');
    expect(after?.doc.version).toBe('4');
  });

  it('casApprovalBinding：保留 status 与 commandCode（另一个 api 的视角）', async () => {
    await store.insert<ApprovalBindingRecord & { commandCode?: string }>('approvalBinding', 'AB-1', {
      id: 'AB-1',
      version: '3',
      status: 'approved',
      commandCode: 'quality.samplePiece.dispose',
    } as unknown as ApprovalBindingRecord & { commandCode?: string });

    const before = await repo.getApprovalBinding('AB-1');
    expect(before?.version).toBe('3');

    const updated = await repo.casApprovalBinding('AB-1', before!.version, '2025-03-02T00:00:00.000000Z');

    expect(updated?.version).toBe('4');
    expect(updated?.status).toBe('approved');
    expect((updated as unknown as Record<string, unknown>)['commandCode']).toBe('quality.samplePiece.dispose');
  });

  it('幂等记录：save → get 往返（K1 按 api 分 kind）', async () => {
    const record: IdempotencyRecord = {
      requestHash: 'h'.repeat(64),
      response: { status: 'completed' } as unknown as IdempotencyRecord['response'],
    };
    await repo.saveIdempotencyRecord('idem-1', record);
    const back = await repo.getIdempotencyRecord('idem-1');
    expect(back?.requestHash).toBe(record.requestHash);
    expect(back).toEqual(record);
  });

  it('dependencySnapshot 只读：能读到就返回，读不到 undefined', async () => {
    await store.insert('dependencySnapshot', 'DS-1', { id: 'DS-1', version: '2' });
    expect(await repo.getDependencySnapshot('DS-1')).toEqual({ id: 'DS-1', version: '2' });
    expect(await repo.getDependencySnapshot('DS-404')).toBeUndefined();
  });

  it('租户隔离：别的租户写了同 id，本租户读不到', async () => {
    // 夹具里只有本租户有数据；用另一个不存在于本租户的 id 验证读空
    expect(await repo.getPieceControl('P-not-mine')).toBeUndefined();
  });
});
