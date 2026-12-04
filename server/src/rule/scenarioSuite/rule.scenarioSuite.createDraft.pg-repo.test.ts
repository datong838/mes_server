/**
 * rule.scenarioSuite.createDraft.pg-repo.test.ts —— 真库测试（K1 幂等 + K2 定义读取 + 草稿插入）。
 *
 * 断言：
 *   ① 定义读取往返
 *   ② 幂等记录 put → get 往返，未命中返回 undefined
 *   ③ 草稿插入后可读回；重复插入抛 RECORD_ALREADY_EXISTS
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { PgRepoError } from '../../db/pg-repo.contract.js';
import { createRuleScenarioSuiteCreateDraftPgRepo } from './rule.scenarioSuite.createDraft.pg-repo.js';
import type {
  CreateDraftResponse,
  DraftRecord,
  StoredReceipt,
} from './rule.scenarioSuite.createDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[rule.scenarioSuite.createDraft.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

// 2026-12-05：本文件原用共用租户 2222…，与另外 7 个 rule pg-repo 测试同一 kind 全清，
// vitest 并行时互相删除对方刚插入的行 → 偶发断言失败。改为本文件专属租户实现隔离。
const TENANT_ID = 'a2079fcc-58fe-4145-8896-20f582268922';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_RULE_DEF = 'ruleDefinition';
const KIND_IDEM = 'idempotency:rule.scenarioSuite.createDraft';
const KIND_DRAFT = 'ruleScenarioSuiteDraft';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createRuleScenarioSuiteCreateDraftPgRepo>;

function makeReceipt(idempotencyKey: string): StoredReceipt {
  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: 'rcpt-1',
      commandCode: 'rule.scenarioSuite.createDraft',
      idempotencyKey,
      resultKind: 'draft',
      completedAt: NOW.toISOString(),
      replayed: false,
      affectedObjects: [
        {
          objectType: 'domain_draft',
          objectId: 'draft-1',
          revisionRef: { kind: 'cas', committedVersion: '1' },
        },
      ],
    },
    result: {
      draftId: 'draft-1',
      draftVersion: '1',
      draftRevisionId: 'rev-1',
      contentDigest: 'a'.repeat(64),
      draftType: 'rule.scenarioSuite',
      state: 'draft',
    },
  };
  return { requestDigest: 'f'.repeat(64), response };
}

function makeDraft(draftId: string, idempotencyKey: string): DraftRecord {
  return {
    draftId,
    draftVersion: '1',
    draftRevisionId: `rev-${draftId}`,
    contentDigest: 'b'.repeat(64),
    idempotencyKey,
    businessDate: '2025-04-01',
    createdAt: NOW.toISOString(),
  };
}

describe('rule.scenarioSuite.createDraft pg-repo（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    // 本文件专属租户必须先落 auth.tenant，否则 records_data 的外键会拒绝插入
    await pool.query(
      `insert into auth.tenant (tenant_id, name) values ($1, $2)
         on conflict (tenant_id) do nothing`,
      [TENANT_ID, 'vitest-isolated-tenant'],
    );
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createRuleScenarioSuiteCreateDraftPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
        [TENANT_ID, KIND_RULE_DEF, KIND_IDEM, KIND_DRAFT],
      );
      // 先清本租户数据行，再删租户（外键顺序不能反）
      await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT_ID]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
      [TENANT_ID, KIND_RULE_DEF, KIND_IDEM, KIND_DRAFT],
    );
  });

  it('get 读回定义记录；不存在返回 undefined', async () => {
    await store.insert(KIND_RULE_DEF, 'RD-1', { id: 'RD-1', version: '3' });
    const def = await repo.get('RD-1');
    expect(def).toMatchObject({ id: 'RD-1', version: '3' });
    expect(await repo.get('RD-404')).toBeUndefined();
  });

  it('幂等记录：saveReceipt → findReceipt 往返；未命中返回 undefined', async () => {
    const receipt = makeReceipt('idem-ss-1');
    await repo.saveReceipt('idem-ss-1', receipt);
    expect(await repo.findReceipt('idem-ss-1')).toEqual(receipt);
    expect(await repo.findReceipt('idem-none')).toBeUndefined();
  });

  it('草稿插入后可读回；重复插入抛 RECORD_ALREADY_EXISTS', async () => {
    const draft = makeDraft('draft-1', 'idem-ss-2');
    await repo.insertDraft(draft);
    expect(await repo.findDraft('draft-1')).toEqual(draft);
    expect(await repo.findDraft('draft-404')).toBeUndefined();

    await expect(repo.insertDraft(draft)).rejects.toBeInstanceOf(PgRepoError);
    await expect(repo.insertDraft(draft)).rejects.toMatchObject({
      code: 'RECORD_ALREADY_EXISTS',
    });
  });

  it('类型上满足 DraftRepo + DefinitionRepo（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'findDraft', 'findReceipt', 'get', 'insertDraft', 'saveReceipt',
    ]);
  });
});
