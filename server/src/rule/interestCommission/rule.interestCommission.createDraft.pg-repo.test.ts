/**
 * rule.interestCommission.createDraft.pg-repo.test.ts —— 真库测试（单 CAS + K1 幂等）。
 *
 * 断言：
 *   ① findDraftByIdempotencyKey 往返（K1 按 api 分）
 *   ② getRuleControl 读回业务版本
 *   ③ commitDraft 成功推进版本；版本过期抛 VERSION_CONFLICT
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createRuleInterestCommissionCreateDraftPgRepo } from './rule.interestCommission.createDraft.pg-repo.js';
import type { StoredDraft } from './rule.interestCommission.createDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[interestCommission.createDraft.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

// 2026-12-05：本文件原用共用租户 2222…，与另外 7 个 rule pg-repo 测试同一 kind 全清，
// vitest 并行时互相删除对方刚插入的行 → 偶发断言失败。改为本文件专属租户实现隔离。
const TENANT_ID = '54dd26fc-7e58-4245-83f9-ce95581d33db';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_RULE_DEF = 'ruleDefinition';
const KIND_CTRL = 'ruleRevisionControl';
const KIND_IDEM = 'idempotency:rule.interestCommission.createDraft';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createRuleInterestCommissionCreateDraftPgRepo>;

function makeDraft(overrides: Partial<StoredDraft> = {}): StoredDraft {
  const idempotencyKey = overrides.idempotencyKey ?? 'idem-ic-1';
  const ruleId = overrides.ruleId ?? 'RULE-IC-1';
  const ruleRevisionId = overrides.ruleRevisionId ?? 'REV-IC-1';
  const ruleVersion = overrides.ruleVersion ?? '2';
  return {
    idempotencyKey,
    fingerprint: overrides.fingerprint ?? 'f'.repeat(64),
    ruleId,
    ruleRevisionId,
    ruleVersion,
    receipt: overrides.receipt ?? {
      receiptId: 'RCPT-IC-1',
      commandCode: 'rule.interestCommission.createDraft',
      idempotencyKey,
      completedAt: NOW.toISOString(),
      resultKind: 'native_rule_authored',
      replayed: false,
      affectedObjects: [
        {
          objectType: 'business_rule_revision',
          objectId: ruleRevisionId,
          revisionRef: { kind: 'cas', committedVersion: ruleVersion },
        },
        {
          objectType: 'rule_revision_control',
          objectId: ruleId,
          revisionRef: { kind: 'cas', committedVersion: ruleVersion },
        },
      ],
    },
    result: overrides.result ?? { ruleRevisionId, ruleVersion },
  };
}

describe('interestCommission.createDraft pg-repo（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    // 本文件专属租户必须先落 auth.tenant，否则 records_data 的外键会拒绝插入
    await pool.query(
      `insert into auth.tenant (tenant_id, name) values ($1, $2)
         on conflict (tenant_id) do nothing`,
      [TENANT_ID, 'vitest-isolated-tenant'],
    );
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createRuleInterestCommissionCreateDraftPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
        [TENANT_ID, KIND_RULE_DEF, KIND_CTRL, KIND_IDEM],
      );
      // 先清本租户数据行，再删租户（外键顺序不能反）
      await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT_ID]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
      [TENANT_ID, KIND_RULE_DEF, KIND_CTRL, KIND_IDEM],
    );
  });

  it('getRuleControl 读回业务版本', async () => {
    await store.insert(KIND_CTRL, 'RULE-IC-1', {
      id: 'RULE-IC-1',
      ruleId: 'RULE-IC-1',
      controlObjectId: 'CTRL-1',
      version: '1',
    });
    const ctrl = await repo.getRuleControl('RULE-IC-1');
    expect(ctrl).toMatchObject({ ruleId: 'RULE-IC-1', controlObjectId: 'CTRL-1', version: '1' });
    expect(await repo.getRuleControl('RULE-404')).toBeUndefined();
  });

  it('commitDraft 成功：写幂等记录并推进两处业务版本', async () => {
    await store.insert(KIND_RULE_DEF, 'RULE-IC-1', { id: 'RULE-IC-1', version: '1' });
    await store.insert(KIND_CTRL, 'RULE-IC-1', {
      id: 'RULE-IC-1',
      ruleId: 'RULE-IC-1',
      controlObjectId: 'CTRL-1',
      version: '1',
    });

    const draft = makeDraft();
    await repo.commitDraft(draft, '1');

    const stored = await repo.findDraftByIdempotencyKey('idem-ic-1');
    expect(stored).toMatchObject({ idempotencyKey: 'idem-ic-1', ruleId: 'RULE-IC-1' });
    expect(stored?.result).toMatchObject({ ruleRevisionId: 'REV-IC-1', ruleVersion: '2' });

    const defRow = await store.get<{ version: string }>(KIND_RULE_DEF, 'RULE-IC-1');
    expect(defRow?.doc.version).toBe('2');
    const ctrl = await repo.getRuleControl('RULE-IC-1');
    expect(ctrl?.version).toBe('2');
  });

  it('commitDraft 版本过期 → 抛 VERSION_CONFLICT 且不落幂等记录', async () => {
    await store.insert(KIND_RULE_DEF, 'RULE-IC-1', { id: 'RULE-IC-1', version: '5' });
    await store.insert(KIND_CTRL, 'RULE-IC-1', {
      id: 'RULE-IC-1',
      ruleId: 'RULE-IC-1',
      controlObjectId: 'CTRL-1',
      version: '5',
    });

    const draft = makeDraft({ idempotencyKey: 'idem-ic-conflict' });
    await expect(repo.commitDraft(draft, '1')).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.commitDraft(draft, '1')).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    expect(await repo.findDraftByIdempotencyKey('idem-ic-conflict')).toBeUndefined();
    const defRow = await store.get<{ version: string }>(KIND_RULE_DEF, 'RULE-IC-1');
    expect(defRow?.doc.version).toBe('5');
  });

  it('findDraftByIdempotencyKey 空键 → 抛 REPO_KEY_UNRESOLVED', async () => {
    await expect(repo.findDraftByIdempotencyKey('')).rejects.toMatchObject({
      code: 'REPO_KEY_UNRESOLVED',
    });
  });

  it('类型上满足 CreateDraftRepo（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual(['commitDraft', 'findDraftByIdempotencyKey', 'getRuleControl']);
  });
});
