/**
 * quality.reverseExemptQuantity.pg-repo.test.ts —— 真库测试（冲销事务 + 幂等）。
 *
 * 断言：
 *   ① commitReversal 正常路径：版本推进、负数冲销记录落库
 *   ② 版本冲突：抛 PgRepoError 且 code=VERSION_CONFLICT
 *   ③ 幂等记录 put → get 往返
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createQualityReverseExemptQuantityPgRepo } from './quality.reverseExemptQuantity.pg-repo.js';
import type {
  CommitReversalInput,
  IdempotencyRecord,
} from './quality.reverseExemptQuantity.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[quality.reverseExemptQuantity.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');

const KIND_IDEM = 'idempotency:quality.reverseExemptQuantity';
const KIND_CONTROL = 'qualityExemptionBasisControl';
const KIND_BINDING = 'approvalCommandBinding';
const KIND_USE_REVERSAL = 'qualityExemptionUseReversal';
const KIND_RELEASE_REVERSAL = 'qualityExemptionReleaseReversal';
const KIND_RESOLUTION = 'qualityExemptionResolution';
const KIND_BALANCE = 'inventoryBalance';
const KIND_DIM_BALANCE = 'inventoryDimensionBalance';
const KIND_AVAIL_STATE = 'inventoryDimensionAvailabilityState';
const KIND_OUTBOX = 'outbox';

const ALL_KINDS = [
  KIND_IDEM, KIND_CONTROL, KIND_BINDING, KIND_USE_REVERSAL, KIND_RELEASE_REVERSAL,
  KIND_RESOLUTION, KIND_BALANCE, KIND_DIM_BALANCE, KIND_AVAIL_STATE, KIND_OUTBOX,
];

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createQualityReverseExemptQuantityPgRepo>;

function buildInput(overrides?: Partial<CommitReversalInput>): CommitReversalInput {
  return {
    controlId: 'CTL-1',
    expectedControlVersion: 3n,
    approvalBindingId: 'BIND-1',
    expectedApprovalBindingVersion: 2n,
    quantityMicro: 500n,
    artifacts: {
      useReversalId: 'USE-REV-1',
      releaseReversalId: 'REL-REV-1',
      resolutionId: 'RES-1',
      inventoryBalanceId: 'BAL-1',
      inventoryDimensionBalanceId: 'DIM-1',
      inventoryAvailabilityStateId: 'AVAIL-1',
    },
    ...overrides,
  };
}

async function seedBase(): Promise<void> {
  await store.insert(KIND_CONTROL, 'CTL-1', { id: 'CTL-1', version: '3' });
  await store.insert(KIND_BINDING, 'BIND-1', { id: 'BIND-1', version: '2' });
  await store.insert(KIND_BALANCE, 'BAL-1', { id: 'BAL-1', version: '5' });
  await store.insert(KIND_DIM_BALANCE, 'DIM-1', { id: 'DIM-1', version: '7' });
  await store.insert(KIND_AVAIL_STATE, 'AVAIL-1', { id: 'AVAIL-1', version: '9' });
}

describe('quality.reverseExemptQuantity pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createQualityReverseExemptQuantityPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind = any($2::text[])`,
        [TENANT_ID, ALL_KINDS],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind = any($2::text[])`,
      [TENANT_ID, ALL_KINDS],
    );
  });

  it('commitReversal 正常路径：版本推进 + 负数冲销记录落库', async () => {
    await seedBase();
    const out = await repo.commitReversal(buildInput());

    expect(out.controlVersion).toBe(4n);
    expect(out.approvalBindingVersion).toBe(3n);
    expect(out.inventoryBalanceVersion).toBe(6n);
    expect(out.inventoryDimensionBalanceVersion).toBe(8n);
    expect(out.inventoryAvailabilityStateVersion).toBe(10n);

    const useRev = await store.get<Record<string, unknown>>(KIND_USE_REVERSAL, 'USE-REV-1');
    expect(useRev?.doc['quantityMicro']).toBe('-500');
    expect(useRev?.doc['reversal']).toBe(true);

    const relRev = await store.get<Record<string, unknown>>(KIND_RELEASE_REVERSAL, 'REL-REV-1');
    expect(relRev?.doc['quantityMicro']).toBe('-500');

    const res = await store.get<Record<string, unknown>>(KIND_RESOLUTION, 'RES-1');
    expect(res?.doc['useReversalId']).toBe('USE-REV-1');

    const ctl = await store.get<Record<string, unknown>>(KIND_CONTROL, 'CTL-1');
    expect(ctl?.doc['version']).toBe('4');
  });

  it('commitReversal 版本冲突：抛 PgRepoError 且 code=VERSION_CONFLICT', async () => {
    await seedBase();
    const bad = buildInput({ expectedControlVersion: 99n });
    await expect(repo.commitReversal(bad)).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commitReversal(bad)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });

  it('commitReversal 目标不存在：抛 PgRepoError 且 code=..._NOT_FOUND', async () => {
    await seedBase();
    const bad = buildInput({
      artifacts: {
        useReversalId: 'USE-REV-X',
        releaseReversalId: null,
        resolutionId: 'RES-X',
        inventoryBalanceId: 'BAL-404',
        inventoryDimensionBalanceId: 'DIM-1',
        inventoryAvailabilityStateId: 'AVAIL-1',
      },
    });
    await expect(repo.commitReversal(bad)).rejects.toMatchObject({
      code: 'INVENTORYBALANCE_NOT_FOUND',
    });
  });

  it('幂等记录：save → find 往返（K1 按 api 分）', async () => {
    const record: IdempotencyRecord = {
      key: 'idem-rev-1',
      fingerprint: 'f'.repeat(64),
      response: {
        status: 'completed',
        receipt: {
          receiptId: 'RCPT-1',
          commandCode: 'quality.reverseExemptQuantity',
          idempotencyKey: 'idem-rev-1',
          completedAt: NOW.toISOString(),
          resultKind: 'exemption_quantity_reversed',
          replayed: false,
          affectedObjects: [],
        },
        result: {
          basisRevisionId: 'BR-1',
          basisUseId: 'BU-1',
          useReversalId: 'USE-REV-1',
          resolutionId: 'RES-1',
          control: { basisRevisionId: 'BR-1', controlId: 'CTL-1', version: '4' },
        },
      },
    };

    await repo.saveIdempotencyRecord(record);
    expect(await repo.findIdempotencyRecord('idem-rev-1')).toEqual(record);
    expect(await repo.findIdempotencyRecord('idem-none')).toBeUndefined();
  });
});
