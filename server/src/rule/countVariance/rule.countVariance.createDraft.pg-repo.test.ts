/**
 * rule.countVariance.createDraft.pg-repo.test.ts —— countVariance 建草稿真库测试。
 *
 * 断言：
 *   ① findDefinition 读回业务版本
 *   ② commit 成功推进版本并写入 revision/control/outbox
 *   ③ 版本过期 commit 抛 VERSION_CONFLICT（repoErrors.versionConflict）
 *   ④ 幂等记录 put → get 往返
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createRuleCountVarianceCreateDraftPgRepo } from './rule.countVariance.createDraft.pg-repo.js';
import type {
  CommitInput,
  RuleDefinitionRecord,
  StoredReceipt,
} from './rule.countVariance.createDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[countVariance.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

// 2026-12-05：本文件原用共用租户 2222…，与另外 7 个 rule pg-repo 测试同一 kind 全清，
// vitest 并行时互相删除对方刚插入的行 → 偶发断言失败。改为本文件专属租户实现隔离。
const TENANT_ID = '88b0ed55-88b3-448a-88f4-e4135fe0e937';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_RULE_DEF = 'ruleDefinition';
const KIND_REVISION = 'ruleRevision';
const KIND_CONTROL = 'ruleRevisionControl';
const KIND_IDEM = 'idempotency:rule.countVariance.createDraft';
const KIND_OUTBOX = 'outbox:rule.countVariance.createDraft';
const ALL_KINDS = [KIND_RULE_DEF, KIND_REVISION, KIND_CONTROL, KIND_IDEM, KIND_OUTBOX];

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createRuleCountVarianceCreateDraftPgRepo>;

function buildCommitInput(overrides?: Partial<CommitInput>): CommitInput {
  return {
    definitionId: 'RD-CV-1',
    expectedVersion: '3',
    nextVersion: '4',
    revision: {
      ruleRevisionId: 'RR-CV-1',
      definitionId: 'RD-CV-1',
      ruleVersion: '4',
      businessDate: '2025-04-01',
      reason: 'initial draft',
      parameters: {
        tolerance: { value: '0.5', uomId: 'UOM-KG' },
        movementWindowMinutes: 30,
        cutoffMethod: 'freeze',
        valuationMethod: 'approved_period_cost',
        lateEventHandling: 'review_required',
      },
      scope: { legalEntityIds: ['LE-1'], siteIds: ['S-1'], itemIds: ['I-1'] },
    },
    control: {
      controlId: 'RC-CV-1',
      definitionId: 'RD-CV-1',
      committedVersion: '4',
    },
    ...overrides,
  };
}

describe('countVariance createDraft pg-repo（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    // 本文件专属租户必须先落 auth.tenant，否则 records_data 的外键会拒绝插入
    await pool.query(
      `insert into auth.tenant (tenant_id, name) values ($1, $2)
         on conflict (tenant_id) do nothing`,
      [TENANT_ID, 'vitest-isolated-tenant'],
    );
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createRuleCountVarianceCreateDraftPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind = any($2::text[])`,
        [TENANT_ID, ALL_KINDS],
      );
      // 先清本租户数据行，再删租户（外键顺序不能反）
      await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT_ID]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind = any($2::text[])`,
      [TENANT_ID, ALL_KINDS],
    );
  });

  it('findDefinition 读回业务版本', async () => {
    await store.insert<RuleDefinitionRecord>(KIND_RULE_DEF, 'RD-CV-1', {
      id: 'RD-CV-1',
      parameterFamily: 'countVariance',
      version: '3',
    });
    const def = await repo.findDefinition('RD-CV-1');
    expect(def).toMatchObject({ id: 'RD-CV-1', version: '3', parameterFamily: 'countVariance' });
    expect(await repo.findDefinition('RD-CV-404')).toBeUndefined();
  });

  it('commit：版本匹配 → 推进版本并写入 revision/control/outbox', async () => {
    await store.insert<RuleDefinitionRecord>(KIND_RULE_DEF, 'RD-CV-1', {
      id: 'RD-CV-1',
      parameterFamily: 'countVariance',
      version: '3',
    });

    await repo.commit(buildCommitInput());

    const def = await repo.findDefinition('RD-CV-1');
    expect(def?.version).toBe('4');

    const revision = await store.get<Record<string, unknown>>(KIND_REVISION, 'RR-CV-1');
    expect(revision?.doc['ruleVersion']).toBe('4');

    const control = await store.get<Record<string, unknown>>(KIND_CONTROL, 'RC-CV-1');
    expect(control?.doc['committedVersion']).toBe('4');

    const outbox = await store.get<Record<string, unknown>>(KIND_OUTBOX, 'RR-CV-1:4');
    expect(outbox?.doc['commandCode']).toBe('rule.countVariance.createDraft');
  });

  it('commit：版本过期 → 抛 VERSION_CONFLICT 且不写 revision', async () => {
    await store.insert<RuleDefinitionRecord>(KIND_RULE_DEF, 'RD-CV-1', {
      id: 'RD-CV-1',
      parameterFamily: 'countVariance',
      version: '5',
    });

    await expect(repo.commit(buildCommitInput())).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commit(buildCommitInput())).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });

    expect(await store.get(KIND_REVISION, 'RR-CV-1')).toBeUndefined();
    expect((await repo.findDefinition('RD-CV-1'))?.version).toBe('5');
  });

  it('commit：定义不存在 → 抛 VERSION_CONFLICT（不静默创建）', async () => {
    await expect(repo.commit(buildCommitInput())).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
    });
    expect(await repo.findDefinition('RD-CV-1')).toBeUndefined();
  });

  it('幂等记录：saveReceipt → findReceipt 往返（K1 按 api 分）', async () => {
    const receipt: StoredReceipt = {
      idempotencyKey: 'idem-cv-1',
      fingerprint: 'f'.repeat(64),
      response: {
        status: 'completed',
        receipt: {
          receiptId: 'RCPT-CV-1',
          commandCode: 'rule.countVariance.createDraft',
          idempotencyKey: 'idem-cv-1',
          completedAt: NOW.toISOString(),
          resultKind: 'native_rule_authored',
          replayed: false,
          affectedObjects: [
            {
              objectType: 'business_rule_revision',
              objectId: 'RR-CV-1',
              revisionRef: { kind: 'cas', committedVersion: '4' },
            },
          ],
        },
        result: { ruleRevisionId: 'RR-CV-1', ruleVersion: '4' },
      },
    };

    await repo.saveReceipt(receipt);
    expect(await repo.findReceipt('idem-cv-1')).toEqual(receipt);
    expect(await repo.findReceipt('idem-none')).toBeUndefined();
  });

  it('类型上满足 CountVarianceRepo（definePgRepo 的编译期约束）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual(['commit', 'findDefinition', 'findReceipt', 'saveReceipt']);
  });
});
