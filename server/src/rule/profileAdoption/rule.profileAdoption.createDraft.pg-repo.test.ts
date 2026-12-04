/**
 * rule.profileAdoption.createDraft.pg-repo.test.ts —— 真库测试（K2 CAS + K1 回执/幂等/outbox）。
 *
 * 断言：
 *   ① getDefinitionVersion 读回业务版本
 *   ② commitDraft 成功推进版本，并写入回执/幂等/outbox
 *   ③ 版本过期 → 抛 PgRepoError 且 code 为 VERSION_CONFLICT，版本不动
 *   ④ 定义不存在 → 抛 PgRepoError 且 code 为 RULEDEFINITION_NOT_FOUND
 *   ⑤ findByIdempotencyKey 往返
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createRuleProfileAdoptionCreateDraftPgRepo } from './rule.profileAdoption.createDraft.pg-repo.js';
import type {
  CommitDraftInput,
  ProfileAdoptionDraftRecord,
} from './rule.profileAdoption.createDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[profileAdoption.createDraft.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

// 2026-12-05：本文件原用共用租户 2222…，与另外 7 个 rule pg-repo 测试同一 kind 全清，
// vitest 并行时互相删除对方刚插入的行 → 偶发断言失败。改为本文件专属租户实现隔离。
const TENANT_ID = '88e48a08-6361-4925-89f3-4378fb941137';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_RULE_DEF = 'ruleDefinition';
const KIND_IDEM = 'idempotency:rule.profileAdoption.createDraft';
const KIND_RECEIPT = 'receipt:rule.profileAdoption.createDraft';
const KIND_OUTBOX = 'outbox';
const ALL_KINDS = [KIND_RULE_DEF, KIND_IDEM, KIND_RECEIPT, KIND_OUTBOX];

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createRuleProfileAdoptionCreateDraftPgRepo>;

function makeRecord(overrides: Partial<ProfileAdoptionDraftRecord> = {}): ProfileAdoptionDraftRecord {
  return {
    receiptId: 'RCP-1',
    idempotencyKey: 'idem-pa-1',
    requestFingerprint: 'f'.repeat(64),
    draftId: 'DRAFT-1',
    definitionId: 'RD-1',
    committedVersion: '4',
    businessDate: '2025-04-01',
    completedAt: NOW.toISOString(),
    ...overrides,
  };
}

function makeInput(overrides: Partial<CommitDraftInput> = {}): CommitDraftInput {
  return {
    record: makeRecord(),
    definitionId: 'RD-1',
    expectedVersion: '3',
    committedVersion: '4',
    ...overrides,
  };
}

describe('profileAdoption.createDraft pg-repo（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    // 本文件专属租户必须先落 auth.tenant，否则 records_data 的外键会拒绝插入
    await pool.query(
      `insert into auth.tenant (tenant_id, name) values ($1, $2)
         on conflict (tenant_id) do nothing`,
      [TENANT_ID, 'vitest-isolated-tenant'],
    );
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createRuleProfileAdoptionCreateDraftPgRepo({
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

  it('getDefinitionVersion 读回业务版本', async () => {
    await store.insert(KIND_RULE_DEF, 'RD-1', { id: 'RD-1', version: '3', parameterFamily: 'profile' });
    expect(await repo.getDefinitionVersion('RD-1')).toBe('3');
    expect(await repo.getDefinitionVersion('RD-404')).toBeUndefined();
  });

  it('commitDraft 成功：推进版本并写入回执/幂等/outbox', async () => {
    await store.insert(KIND_RULE_DEF, 'RD-1', { id: 'RD-1', version: '3', parameterFamily: 'profile' });

    await repo.commitDraft(makeInput());

    expect(await repo.getDefinitionVersion('RD-1')).toBe('4');

    const receipt = await store.get<ProfileAdoptionDraftRecord>(KIND_RECEIPT, 'RCP-1');
    expect(receipt?.doc).toMatchObject({ receiptId: 'RCP-1', committedVersion: '4' });

    const idem = await repo.findByIdempotencyKey('idem-pa-1');
    expect(idem).toMatchObject({ receiptId: 'RCP-1', definitionId: 'RD-1' });

    const outbox = await store.get<Record<string, unknown>>(KIND_OUTBOX, 'RCP-1');
    expect(outbox?.doc['topic']).toBe('rule.profileAdoption.draft.committed');

    // K2 不丢其它投影字段
    const raw = await store.get<Record<string, unknown>>(KIND_RULE_DEF, 'RD-1');
    expect(raw?.doc['parameterFamily']).toBe('profile');
    expect(raw?.doc['version']).toBe('4');
  });

  it('commitDraft 版本过期：抛 PgRepoError 且 code=VERSION_CONFLICT，版本不动', async () => {
    await store.insert(KIND_RULE_DEF, 'RD-1', { id: 'RD-1', version: '5', parameterFamily: 'profile' });

    await expect(repo.commitDraft(makeInput())).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commitDraft(makeInput())).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    expect(await repo.getDefinitionVersion('RD-1')).toBe('5');
    expect(await store.get(KIND_RECEIPT, 'RCP-1')).toBeUndefined();
  });

  it('commitDraft 定义不存在：抛 PgRepoError 且 code=RULEDEFINITION_NOT_FOUND', async () => {
    await expect(repo.commitDraft(makeInput({ definitionId: 'RD-404' })))
      .rejects.toMatchObject({ code: 'RULEDEFINITION_NOT_FOUND' });
    expect(await store.get(KIND_RULE_DEF, 'RD-404')).toBeUndefined();
  });

  it('findByIdempotencyKey：未命中返回 undefined', async () => {
    expect(await repo.findByIdempotencyKey('idem-none')).toBeUndefined();
  });
});
