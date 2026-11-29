/**
 * rule.submitDraft.pg-repo.test.ts —— 提交草稿真库测试（多实体 CAS + 幂等）。
 *
 * 断言：
 *   ① 正常路径：applySubmitDraft 推进两个实体版本并返回 applied
 *   ② 版本过期：返回 version_conflict（不抛异常）
 *   ③ 幂等记录：save → get 往返
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { createRuleSubmitDraftPgRepo } from './rule.submitDraft.pg-repo.js';
import type {
  ApplySubmitDraftCommand,
  StoredIdempotencyRecord,
  SubmitDraftRequest,
  SubmitDraftResponse,
} from './rule.submitDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[rule.submitDraft.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_REVISION = 'businessRuleRevision';
const KIND_CONTROL = 'ruleRevisionControl';
const KIND_IDEM = 'idempotency:rule.submitDraft';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createRuleSubmitDraftPgRepo>;

function makeRequest(overrides?: Partial<SubmitDraftRequest>): SubmitDraftRequest {
  return {
    schemaVersion: 'u21-native-rule-lifecycle.2',
    idempotencyKey: 'idem-submit-1',
    businessDate: '2025-04-01',
    reason: 'submit draft',
    payload: {
      ruleRevision: { id: 'REV-1', expectedVersion: '1' },
      ruleControl: { id: 'CTL-1', expectedVersion: '1' },
      contentDigest: 'a'.repeat(64),
      scopeDigest: 'b'.repeat(64),
      validationRunId: 'VAL-1',
      simulationRunId: 'SIM-1',
      scopeConflictRunId: 'SC-1',
      workflowPolicyRevision: { id: 'WPR-1', expectedVersion: '1' },
    },
    ...overrides,
  };
}

function makeCommand(request: SubmitDraftRequest): ApplySubmitDraftCommand {
  return { request, requestHash: 'f'.repeat(64), receivedAt: NOW.toISOString() };
}

describe('rule.submitDraft pg-repo（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createRuleSubmitDraftPgRepo({ pool, tenantId: TENANT_ID, now: () => NOW });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
        [TENANT_ID, KIND_REVISION, KIND_CONTROL, KIND_IDEM],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
      [TENANT_ID, KIND_REVISION, KIND_CONTROL, KIND_IDEM],
    );
  });

  it('正常路径：applySubmitDraft 推进版本并返回 applied', async () => {
    await store.insert(KIND_REVISION, 'REV-1', { id: 'REV-1', version: '1', status: 'draft' });
    await store.insert(KIND_CONTROL, 'CTL-1', { id: 'CTL-1', version: '1', status: 'draft' });

    const result = await repo.applySubmitDraft(makeCommand(makeRequest()));
    expect(result.kind).toBe('applied');
    if (result.kind !== 'applied') throw new Error('unreachable');
    expect(result.outcome.ruleRevision).toMatchObject({ id: 'REV-1', rowVersion: '2', status: 'submitted' });
    expect(result.outcome.ruleControl).toMatchObject({ id: 'CTL-1', rowVersion: '2', status: 'submitted' });
    expect(result.outcome.affectedObjects).toHaveLength(2);

    const rev = await store.get<{ version: string; status: string }>(KIND_REVISION, 'REV-1');
    expect(rev?.doc.version).toBe('2');
    expect(rev?.doc.status).toBe('submitted');
  });

  it('版本过期：返回 version_conflict 且不推进版本', async () => {
    await store.insert(KIND_REVISION, 'REV-1', { id: 'REV-1', version: '5', status: 'draft' });
    await store.insert(KIND_CONTROL, 'CTL-1', { id: 'CTL-1', version: '1', status: 'draft' });

    const result = await repo.applySubmitDraft(makeCommand(makeRequest()));
    expect(result).toMatchObject({
      kind: 'version_conflict',
      objectType: 'business_rule_revision',
      objectId: 'REV-1',
      expectedVersion: '1',
      actualVersion: '5',
    });

    const rev = await store.get<{ version: string }>(KIND_REVISION, 'REV-1');
    expect(rev?.doc.version).toBe('5');
  });

  it('幂等记录：save → get 往返（K1 按 api 分）', async () => {
    const response: SubmitDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: 'RCP-1',
        commandCode: 'rule.submitDraft',
        idempotencyKey: 'idem-submit-1',
        completedAt: NOW.toISOString(),
        resultKind: 'native_submitDraft_completed',
        replayed: false,
        affectedObjects: [],
      },
      result: {
        ruleRevision: { id: 'REV-1', rowVersion: '2', status: 'submitted' },
        ruleControl: { id: 'CTL-1', rowVersion: '2', status: 'submitted' },
      },
    };
    const record: StoredIdempotencyRecord = {
      idempotencyKey: 'idem-submit-1',
      requestHash: 'f'.repeat(64),
      response,
    };

    await repo.saveIdempotencyRecord(record);
    expect(await repo.getIdempotencyRecord('idem-submit-1')).toEqual(record);
    expect(await repo.getIdempotencyRecord('idem-none')).toBeNull();
  });

  it('类型上满足 SubmitDraftRepo（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'applySubmitDraft', 'getIdempotencyRecord', 'saveIdempotencyRecord',
    ]);
  });
});
