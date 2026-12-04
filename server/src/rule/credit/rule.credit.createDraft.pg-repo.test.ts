/**
 * rule.credit.createDraft.pg-repo.test.ts —— 真库测试（读已提交版本 + 条件提交 + 幂等）。
 *
 * 断言：
 *   ① readCommittedVersion 读回业务版本
 *   ② commitRevision 版本匹配 → 推进版本并写 ruleRevisionControl；过期 → VERSION_CONFLICT
 *   ③ 幂等记录 findCommand/saveCommand 往返
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createRuleCreditCreateDraftPgRepo } from './rule.credit.createDraft.pg-repo.js';
import type { StoredCommandRecord } from './rule.credit.createDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[rule.credit.createDraft.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

// 2026-12-05：本文件原用共用租户 2222…，与另外 7 个 rule pg-repo 测试同一 kind 全清，
// vitest 并行时互相删除对方刚插入的行 → 偶发断言失败。改为本文件专属租户实现隔离。
const TENANT_ID = '4b04831d-e52b-43c8-8d5b-ecc230c5a6cf';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_RULE_DEF = 'ruleDefinition';
const KIND_REV_CTRL = 'ruleRevisionControl';
const KIND_IDEM = 'idempotency:rule.credit.createDraft';
const KINDS = [KIND_RULE_DEF, KIND_REV_CTRL, KIND_IDEM];

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createRuleCreditCreateDraftPgRepo>;

async function cleanup(): Promise<void> {
  await pool.query(
    `delete from records_data where tenant_id = $1 and kind = any($2::text[])`,
    [TENANT_ID, KINDS],
  );
}

describe('rule.credit.createDraft pg-repo（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    // 本文件专属租户必须先落 auth.tenant，否则 records_data 的外键会拒绝插入
    await pool.query(
      `insert into auth.tenant (tenant_id, name) values ($1, $2)
         on conflict (tenant_id) do nothing`,
      [TENANT_ID, 'vitest-isolated-tenant'],
    );
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createRuleCreditCreateDraftPgRepo({
      pool,
      tenantId: TENANT_ID,
      now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await cleanup();
      // 先清本租户数据行，再删租户（外键顺序不能反）
      await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT_ID]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await cleanup();
  });

  it('readCommittedVersion 读回业务版本', async () => {
    await store.insert(KIND_RULE_DEF, 'RC-1', { id: 'RC-1', version: '3' });
    expect(await repo.readCommittedVersion('RC-1')).toBe('3');
    expect(await repo.readCommittedVersion('RC-404')).toBeUndefined();
  });

  it('commitRevision：版本匹配 → 推进并写控制行；过期 → VERSION_CONFLICT', async () => {
    await store.insert(KIND_RULE_DEF, 'RC-2', { id: 'RC-2', version: '3' });

    const result = await repo.commitRevision({
      ruleId: 'RC-2',
      expectedVersion: '3',
      nextVersion: '4',
    });
    expect(result.ruleVersion).toBe('4');
    expect(result.ruleRevisionId).toBeTruthy();
    expect(result.ruleRevisionControlId).toBeTruthy();
    expect(await repo.readCommittedVersion('RC-2')).toBe('4');

    const ctrl = await store.get<{ id: string; ruleId: string; version: string }>(
      KIND_REV_CTRL,
      result.ruleRevisionControlId,
    );
    expect(ctrl?.doc).toMatchObject({ ruleId: 'RC-2', version: '4' });

    await expect(
      repo.commitRevision({ ruleId: 'RC-2', expectedVersion: '3', nextVersion: '5' }),
    ).rejects.toBeInstanceOf(PgRepoError);
    expect(await repo.readCommittedVersion('RC-2')).toBe('4');
  });

  it('commitRevision：规则不存在 → RULE_DEFINITION_NOT_FOUND', async () => {
    await expect(
      repo.commitRevision({ ruleId: 'RC-404', expectedVersion: '1', nextVersion: '2' }),
    ).rejects.toMatchObject({ code: 'RULEDEFINITION_NOT_FOUND' });
  });

  it('幂等记录：saveCommand → findCommand 往返（K1 按 api 分）', async () => {
    const record: StoredCommandRecord = {
      idempotencyKey: 'idem-rc-1',
      fingerprint: 'f'.repeat(64),
      response: {
        status: 'completed',
        receipt: {
          receiptId: 'rcpt-1',
          commandCode: 'rule.credit.createDraft',
          idempotencyKey: 'idem-rc-1',
          completedAt: NOW.toISOString(),
          resultKind: 'native_rule_authored',
          replayed: false,
          affectedObjects: [],
        },
        result: { ruleRevisionId: 'rev-1', ruleVersion: '4' },
      },
    };

    await repo.saveCommand(record);
    expect(await repo.findCommand('idem-rc-1')).toEqual(record);
    expect(await repo.findCommand('idem-none')).toBeUndefined();
  });

  it('类型上满足 RuleCreditDraftRepository（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'commitRevision',
      'findCommand',
      'readCommittedVersion',
      'saveCommand',
    ]);
  });
});
