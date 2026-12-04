/**
 * partitionCapacity.pg-repo.test.ts —— 尖兵②真库测试（单 CAS + K2 补丁）。
 *
 * 断言三条：
 *   ① CAS 成功返回 true 且业务版本推进（'3'→'4'）
 *   ② 版本过期返回 false（handler 据此返 VERSION_CONFLICT，不产生异常）
 *   ③ CAS 不丢其它投影字段（parameterFamily 是 countVariance 视角的字段）
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { createRulePartitionCapacityCreateDraftPgRepo } from './rule.partitionCapacity.createDraft.pg-repo.js';
import type { RuleDefinitionRecord } from './rule.partitionCapacity.createDraft.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[partitionCapacity.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

// 2026-12-05：本文件原用共用租户 2222…，与另外 7 个 rule pg-repo 测试同一 kind 全清，
// vitest 并行时互相删除对方刚插入的行 → 偶发断言失败。改为本文件专属租户实现隔离。
const TENANT_ID = '2b2f065c-8f3a-4116-8909-b523a9e8f72b';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_RULE_DEF = 'ruleDefinition';
const KIND_IDEM = 'idempotency:rule.partitionCapacity.createDraft';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createRulePartitionCapacityCreateDraftPgRepo>;

describe('partitionCapacity pg-repo（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    // 本文件专属租户必须先落 auth.tenant，否则 records_data 的外键会拒绝插入
    await pool.query(
      `insert into auth.tenant (tenant_id, name) values ($1, $2)
         on conflict (tenant_id) do nothing`,
      [TENANT_ID, 'vitest-isolated-tenant'],
    );
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createRulePartitionCapacityCreateDraftPgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(`delete from records_data where tenant_id = $1 and kind in ($2,$3)`,
        [TENANT_ID, KIND_RULE_DEF, KIND_IDEM]);
      // 先清本租户数据行，再删租户（外键顺序不能反）
      await pool.query('delete from auth.tenant where tenant_id = $1', [TENANT_ID]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(`delete from records_data where tenant_id = $1 and kind in ($2,$3)`,
      [TENANT_ID, KIND_RULE_DEF, KIND_IDEM]);
  });

  it('getDefinition 读回业务版本', async () => {
    await store.insert(KIND_RULE_DEF, 'RD-1', { id: 'RD-1', version: '3', parameterFamily: 'capacity' });
    const def = await repo.getDefinition('RD-1');
    expect(def).toMatchObject({ id: 'RD-1', version: '3' });
  });

  it('compareAndSwapVersion：版本匹配 → true 且推进；过期 → false 且不动', async () => {
    await store.insert(KIND_RULE_DEF, 'RD-2', { id: 'RD-2', version: '3', parameterFamily: 'capacity' });

    expect(await repo.compareAndSwapVersion('RD-2', '3', '4')).toBe(true);
    expect((await repo.getDefinition('RD-2'))?.version).toBe('4');

    expect(await repo.compareAndSwapVersion('RD-2', '3', '5')).toBe(false);
    expect((await repo.getDefinition('RD-2'))?.version).toBe('4');
  });

  it('CAS 不丢其它投影字段（parameterFamily）', async () => {
    await store.insert(KIND_RULE_DEF, 'RD-3', { id: 'RD-3', version: '1', parameterFamily: 'partition' });
    await repo.compareAndSwapVersion('RD-3', '1', '2');

    const raw = await store.get<Record<string, unknown>>(KIND_RULE_DEF, 'RD-3');
    expect(raw?.doc['parameterFamily']).toBe('partition');
    expect(raw?.doc['version']).toBe('2');
  });

  it('定义不存在时 CAS 返回 false（不静默创建）', async () => {
    expect(await repo.compareAndSwapVersion('RD-404', '1', '2')).toBe(false);
    expect(await store.get(KIND_RULE_DEF, 'RD-404')).toBeUndefined();
  });

  it('幂等记录：put → get 往返（K1 按 api 分）', async () => {
    const record = {
      idempotencyKey: 'idem-pc-1',
      requestFingerprint: 'f'.repeat(64),
      response: { status: 'completed' },
    } as unknown as Parameters<typeof repo.putIdempotencyRecord>[0];

    await repo.putIdempotencyRecord(record);
    expect(await repo.getIdempotencyRecord('idem-pc-1')).toEqual(record);
    expect(await repo.getIdempotencyRecord('idem-none')).toBeUndefined();
  });

  it('类型上满足 CreateDraftRepo（definePgRepo 的编译期约束）', () => {
    // 运行时也验证：四个方法都在
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual([
      'compareAndSwapVersion', 'getDefinition', 'getIdempotencyRecord', 'putIdempotencyRecord',
    ]);
  });
});
