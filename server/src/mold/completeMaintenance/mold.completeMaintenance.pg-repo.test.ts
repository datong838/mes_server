/**
 * mold.completeMaintenance.pg-repo.test.ts —— 真库测试（K2 聚合提交 + K1 回执）。
 *
 * 断言：
 *   ① 回执 put → findReceipt 往返；不存在返回 null
 *   ② loadMold 读回聚合状态
 *   ③ commit 原子推进三个聚合实体 + 回执落库
 *   ④ 版本过期 → 抛 VERSION_CONFLICT（事务回滚，回执不落库）
 *   ⑤ 入参非法 → 抛 REPO_KEY_UNRESOLVED
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createMoldCompleteMaintenancePgRepo } from './mold.completeMaintenance.pg-repo.js';
import type {
  CommitCompletionInput,
  MoldAggregateState,
  StoredReceipt,
} from './mold.completeMaintenance.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[mold.completeMaintenance.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_MOLD = 'mold';
const KIND_MAINTENANCE = 'maintenance';
const KIND_EXECUTION = 'maintenanceExecution';
const KIND_RECEIPT = 'receipt:mold.completeMaintenance';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createMoldCompleteMaintenancePgRepo>;

function makeState(overrides: Partial<MoldAggregateState> = {}): MoldAggregateState {
  return {
    moldId: 'MOLD-1',
    moldVersion: '3',
    requestId: 'REQ-1',
    requestVersion: '2',
    maintenanceId: 'MNT-1',
    maintenanceVersion: '2',
    maintenanceKind: 'repair',
    plannedStartAt: '2025-03-30T00:00:00.000Z',
    plannedFinishAt: '2025-03-31T00:00:00.000Z',
    requestDocument: {
      schemaRevisionId: 'SR-1',
      documentRevisionId: 'DR-1',
      digest: 'a'.repeat(64),
    },
    currentApprovalBindingId: 'AB-1',
    executionId: 'EXE-1',
    executionVersion: '1',
    executionStartedAt: '2025-03-30T01:00:00.000Z',
    ...overrides,
  };
}

function makeReceipt(overrides: Partial<StoredReceipt> = {}): StoredReceipt {
  return {
    idempotencyKey: 'idem-mold-cm-1',
    requestDigest: 'b'.repeat(64),
    completedAt: '2025-04-01T00:00:00.000Z',
    response: {
      schemaVersion: 'u22-mold-maintenance.design.2',
      status: 'completed',
      receipt: {
        receiptId: 'RCPT-1',
        commandCode: 'mold.completeMaintenance',
        idempotencyKey: 'idem-mold-cm-1',
        requestDigest: 'b'.repeat(64),
        completedAt: '2025-04-01T00:00:00.000Z',
        replayed: false,
      },
      result: {
        kind: 'maintenance_completed',
        request: {
          id: 'REQ-1',
          version: '2',
          moldId: 'MOLD-1',
          requestState: 'completed',
          maintenanceKind: 'repair',
          plannedStartAt: '2025-03-30T00:00:00.000Z',
          plannedFinishAt: '2025-03-31T00:00:00.000Z',
          requestDocument: {
            schemaRevisionId: 'SR-1',
            documentRevisionId: 'DR-1',
            digest: 'a'.repeat(64),
          },
          currentApprovalBindingId: 'AB-1',
        },
        execution: {
          id: 'EXE-1',
          version: '1',
          requestId: 'REQ-1',
          moldId: 'MOLD-1',
          status: 'completed',
          startedAt: '2025-03-30T01:00:00.000Z',
          finishedAt: '2025-04-01T00:00:00.000Z',
        },
      },
    },
    ...overrides,
  };
}

async function seedAggregate(state: MoldAggregateState): Promise<void> {
  await store.insert(KIND_MOLD, state.moldId, {
    id: state.moldId,
    version: state.moldVersion,
    moldId: state.moldId,
    requestId: state.requestId,
    requestVersion: state.requestVersion,
    maintenanceId: state.maintenanceId,
    maintenanceVersion: state.maintenanceVersion,
    maintenanceKind: state.maintenanceKind,
    plannedStartAt: state.plannedStartAt,
    plannedFinishAt: state.plannedFinishAt,
    requestDocument: state.requestDocument,
    currentApprovalBindingId: state.currentApprovalBindingId,
    executionId: state.executionId,
    executionVersion: state.executionVersion,
    executionStartedAt: state.executionStartedAt,
  });
  await store.insert(KIND_MAINTENANCE, state.requestId, {
    id: state.requestId,
    version: state.requestVersion,
    moldId: state.moldId,
    requestId: state.requestId,
    requestVersion: state.requestVersion,
    maintenanceKind: state.maintenanceKind,
    plannedStartAt: state.plannedStartAt,
    plannedFinishAt: state.plannedFinishAt,
    requestDocument: state.requestDocument,
    currentApprovalBindingId: state.currentApprovalBindingId,
    executionId: state.executionId,
    executionVersion: state.executionVersion,
    executionStartedAt: state.executionStartedAt,
  });
  await store.insert(KIND_EXECUTION, state.executionId, {
    id: state.executionId,
    version: state.executionVersion,
    requestId: state.requestId,
    moldId: state.moldId,
    status: 'completed',
    startedAt: state.executionStartedAt,
    finishedAt: state.executionStartedAt,
  });
}

describe('mold.completeMaintenance pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createMoldCompleteMaintenancePgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4,$5)`,
        [TENANT_ID, KIND_MOLD, KIND_MAINTENANCE, KIND_EXECUTION, KIND_RECEIPT],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4,$5)`,
      [TENANT_ID, KIND_MOLD, KIND_MAINTENANCE, KIND_EXECUTION, KIND_RECEIPT],
    );
  });

  it('findReceipt：不存在返回 null；put 后往返一致', async () => {
    expect(await repo.findReceipt('idem-mold-cm-1')).toBeNull();

    const receipt = makeReceipt();
    await store.put(KIND_RECEIPT, receipt.idempotencyKey, {
      idempotencyKey: receipt.idempotencyKey,
      requestDigest: receipt.requestDigest,
      completedAt: receipt.completedAt,
      response: receipt.response,
    });

    const found = await repo.findReceipt('idem-mold-cm-1');
    expect(found).not.toBeNull();
    expect(found).toMatchObject({
      idempotencyKey: 'idem-mold-cm-1',
      requestDigest: 'b'.repeat(64),
      completedAt: '2025-04-01T00:00:00.000Z',
    });
    expect(found?.response.status).toBe('completed');
  });

  it('loadMold：读回聚合状态；不存在返回 null', async () => {
    expect(await repo.loadMold('MOLD-404')).toBeNull();

    const state = makeState();
    await seedAggregate(state);

    const loaded = await repo.loadMold('MOLD-1');
    expect(loaded).not.toBeNull();
    expect(loaded).toMatchObject({
      moldId: 'MOLD-1',
      moldVersion: '3',
      requestId: 'REQ-1',
      requestVersion: '2',
      executionId: 'EXE-1',
      executionVersion: '1',
      maintenanceKind: 'repair',
    });
  });

  it('commit：原子推进聚合 + 回执落库', async () => {
    const state = makeState();
    await seedAggregate(state);

    const receipt = makeReceipt();
    const input: CommitCompletionInput = { state, receipt };
    await repo.commit(input);

    const stored = await repo.findReceipt('idem-mold-cm-1');
    expect(stored).not.toBeNull();
    expect(stored?.response.result.kind).toBe('maintenance_completed');

    const moldRow = await store.get<Record<string, unknown>>(KIND_MOLD, 'MOLD-1');
    expect(moldRow?.doc['requestId']).toBe('REQ-1');
    expect(moldRow?.doc['executionId']).toBe('EXE-1');

    const execRow = await store.get<Record<string, unknown>>(KIND_EXECUTION, 'EXE-1');
    expect(execRow?.doc['status']).toBe('completed');
    expect(execRow?.doc['finishedAt']).toBe('2025-04-01T00:00:00.000Z');
  });

  it('commit：版本过期 → 抛 VERSION_CONFLICT 且回执不落库', async () => {
    const state = makeState();
    await seedAggregate(state);

    // 先把 mold 版本推进，制造过期
    await store.patch<Record<string, unknown>>(KIND_MOLD, 'MOLD-1', '3', (current) => ({
      ...current,
      version: '4',
    }));

    const receipt = makeReceipt({ idempotencyKey: 'idem-mold-cm-stale' });
    const input: CommitCompletionInput = { state, receipt };

    await expect(repo.commit(input)).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commit(input)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    expect(await repo.findReceipt('idem-mold-cm-stale')).toBeNull();
  });

  it('commit：入参非法 → 抛 REPO_KEY_UNRESOLVED', async () => {
    const bad = {
      state: makeState({ moldId: '' }),
      receipt: makeReceipt(),
    } as CommitCompletionInput;

    await expect(repo.commit(bad)).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commit(bad)).rejects.toMatchObject({ code: 'REPO_KEY_UNRESOLVED' });
  });

  it('类型上满足 CompleteMaintenanceRepo（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual(['commit', 'findReceipt', 'loadMold']);
  });
});
