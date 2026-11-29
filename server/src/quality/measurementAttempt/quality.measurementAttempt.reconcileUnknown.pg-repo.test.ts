/**
 * quality.measurementAttempt.reconcileUnknown.pg-repo.test.ts —— 真库测试。
 *
 * 断言：
 *   ① 读回三个 K2 实体
 *   ② commit 事务内推进三个业务版本并写 receipt/outbox
 *   ③ 版本过期 → 抛 VERSION_CONFLICT（PgRepoError）
 *   ④ 幂等记录 put → get 往返
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createQualityMeasurementAttemptReconcileUnknownPgRepo } from './quality.measurementAttempt.reconcileUnknown.pg-repo.js';
import type {
  AttemptControlRecord,
  IdempotencyRecord,
  ReconcileCommitPlan,
  ReconcileUnknownResponse,
  SamplePieceControlRecord,
  ApprovalBindingRecord,
} from './quality.measurementAttempt.reconcileUnknown.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[reconcileUnknown.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_ATTEMPT = 'qualityMeasurementAttemptControl';
const KIND_SAMPLE = 'qualitySamplePieceControl';
const KIND_APPROVAL = 'approvalCommandBinding';
const KIND_IDEM = 'idempotency:quality.measurementAttempt.reconcileUnknown';
const KIND_RECEIPT = 'receipt:quality.measurementAttempt.reconcileUnknown';
const KIND_OUTBOX = 'outbox_data';
const ALL_KINDS = [KIND_ATTEMPT, KIND_SAMPLE, KIND_APPROVAL, KIND_IDEM, KIND_RECEIPT, KIND_OUTBOX];

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createQualityMeasurementAttemptReconcileUnknownPgRepo>;

function makePlan(overrides: Partial<ReconcileCommitPlan> = {}): ReconcileCommitPlan {
  return {
    receiptId: 'RCPT-1',
    attemptControlId: 'AC-1',
    expectedAttemptVersion: '1',
    samplePieceControlId: 'SP-1',
    expectedSamplePieceVersion: '1',
    approvalBindingId: 'AB-1',
    expectedApprovalVersion: '1',
    operatorId: 'OP-1',
    reason: 'reconcile unknown attempt',
    businessDate: '2025-04-01',
    sourceInputRevisionId: 'REV-1',
    originalExecutionKey: 'exec-key-1',
    reconciledAt: NOW.toISOString(),
    ...overrides,
  };
}

async function seedControls(): Promise<void> {
  const attempt: AttemptControlRecord = {
    id: 'AC-1',
    attemptId: 'ATT-1',
    samplePieceControlId: 'SP-1',
    version: '1',
    state: 'unknown',
    originalExecutionKey: 'exec-key-1',
  };
  const sample: SamplePieceControlRecord = { id: 'SP-1', version: '1', state: 'pending' };
  const approval: ApprovalBindingRecord = {
    id: 'AB-1',
    version: '1',
    commandCode: 'quality.measurementAttempt.reconcileUnknown',
  };
  await store.insert(KIND_ATTEMPT, attempt.id, attempt);
  await store.insert(KIND_SAMPLE, sample.id, sample);
  await store.insert(KIND_APPROVAL, approval.id, approval);
}

describe('quality.measurementAttempt.reconcileUnknown pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createQualityMeasurementAttemptReconcileUnknownPgRepo({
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

  it('读回三个 K2 实体', async () => {
    await seedControls();
    expect(await repo.getAttemptControl('AC-1')).toMatchObject({ id: 'AC-1', version: '1', state: 'unknown' });
    expect(await repo.getSamplePieceControl('SP-1')).toMatchObject({ id: 'SP-1', version: '1', state: 'pending' });
    expect(await repo.getApprovalBinding('AB-1')).toMatchObject({ id: 'AB-1', version: '1' });
    expect(await repo.getAttemptControl('AC-404')).toBeUndefined();
  });

  it('commit：事务内推进三个业务版本并写 receipt/outbox', async () => {
    await seedControls();
    const result = await repo.commit(makePlan());
    expect(result).toEqual({
      attemptVersion: '2',
      samplePieceVersion: '2',
      approvalVersion: '2',
    });

    const attempt = await repo.getAttemptControl('AC-1');
    expect(attempt?.version).toBe('2');
    expect(attempt?.state).toBe('reconciled');

    const sample = await repo.getSamplePieceControl('SP-1');
    expect(sample?.version).toBe('2');
    expect(sample?.state).toBe('measured');

    const approval = await repo.getApprovalBinding('AB-1');
    expect(approval?.version).toBe('2');

    const receipt = await store.get<Record<string, unknown>>(KIND_RECEIPT, 'RCPT-1');
    expect(receipt?.doc['receiptId']).toBe('RCPT-1');
    expect(receipt?.doc['resultKind']).toBe('measurement_reconciled');

    const outbox = await store.get<Record<string, unknown>>(KIND_OUTBOX, 'RCPT-1:reconciled');
    expect(outbox?.doc['aggregateId']).toBe('AC-1');
  });

  it('commit：版本过期 → 抛 VERSION_CONFLICT 且不落 receipt', async () => {
    await seedControls();
    const bad = makePlan({ expectedAttemptVersion: '9' });
    await expect(repo.commit(bad)).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commit(bad)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    expect(await store.get(KIND_RECEIPT, 'RCPT-1')).toBeUndefined();
    expect((await repo.getAttemptControl('AC-1'))?.version).toBe('1');
  });

  it('幂等记录：put → get 往返（K1 按 api 分）', async () => {
    const response: ReconcileUnknownResponse = {
      status: 'completed',
      receipt: {
        receiptId: 'RCPT-1',
        commandCode: 'quality.measurementAttempt.reconcileUnknown',
        idempotencyKey: 'idem-1',
        resultKind: 'measurement_reconciled',
        completedAt: NOW.toISOString(),
        replayed: false,
        affectedObjects: [],
      },
      result: {
        attempt: { attemptId: 'ATT-1', controlId: 'AC-1', version: '2' },
      },
    };
    const record: IdempotencyRecord = {
      idempotencyKey: 'idem-1',
      fingerprint: 'f'.repeat(64),
      response,
    };

    await repo.putIdempotencyRecord('idem-1', record);
    expect(await repo.getIdempotencyRecord('idem-1')).toEqual(record);
    expect(await repo.getIdempotencyRecord('idem-none')).toBeUndefined();
  });

  it('类型上满足 ReconcileUnknownStore（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'commit',
      'getApprovalBinding',
      'getAttemptControl',
      'getIdempotencyRecord',
      'getSamplePieceControl',
      'putIdempotencyRecord',
    ]);
  });
});
