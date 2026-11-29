/**
 * rule.retireFuture.pg-repo.test.ts —— 真库测试（双 CAS + 事务 + K1 幂等）。
 *
 * 断言：
 *   ① 双 CAS 成功 → ok:true 且两个业务版本都推进
 *   ② 修订版本过期 → ok:false code=RULE_REVISION_VERSION_CONFLICT，且控制版本不动
 *   ③ 控制版本过期 → ok:false code=RULE_CONTROL_VERSION_CONFLICT，且修订版本回滚
 *   ④ 修订不存在 → ok:false code=RULE_REVISION_NOT_FOUND
 *   ⑤ 控制不存在 → ok:false code=RULE_CONTROL_NOT_FOUND
 *   ⑥ 幂等记录 put → get 往返
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore } from '../../db/json-store.js';
import { createRuleRetireFuturePgRepo } from './rule.retireFuture.pg-repo.js';
import type { StoredIdempotencyRecord } from './rule.retireFuture.handler.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[rule.retireFuture.pg-repo.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

// 专用租户：与 rule.credit 的 pg-repo 测试共用 22222222 时会互相删 `ruleDefinition`，
// 并行跑必冲突（2026-11-29 实测：单独跑绿、并行跑红）。测试数据必须是本文件独占的。
const TENANT_ID = '88888888-8888-4888-8888-888888888888';
const NOW = new Date('2025-04-01T00:00:00.000Z');
const KIND_RULE_DEF = 'ruleDefinition';
const KIND_RULE_CTRL = 'ruleRevisionControl';
const KIND_IDEM = 'idempotency:rule.retireFuture';

let pool: Pool;
let store: ReturnType<typeof createJsonStore>;
let repo: ReturnType<typeof createRuleRetireFuturePgRepo>;

describe('rule.retireFuture pg-repo（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    await pool.query(
      `insert into auth.tenant (tenant_id, name, status) values ($1,'retireFuture-test','active')
       on conflict (tenant_id) do nothing`,
      [TENANT_ID],
    );
    store = createJsonStore({ db: pool, tenantId: TENANT_ID, now: () => NOW });
    repo = createRuleRetireFuturePgRepo({
      pool, tenantId: TENANT_ID, now: () => NOW,
    });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
        [TENANT_ID, KIND_RULE_DEF, KIND_RULE_CTRL, KIND_IDEM],
      );
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(
      `delete from records_data where tenant_id = $1 and kind in ($2,$3,$4)`,
      [TENANT_ID, KIND_RULE_DEF, KIND_RULE_CTRL, KIND_IDEM],
    );
  });

  it('双 CAS 成功：两个业务版本都推进', async () => {
    await store.insert(KIND_RULE_DEF, 'RR-1', { id: 'RR-1', rowVersion: '3', status: 'draft' });
    await store.insert(KIND_RULE_CTRL, 'RC-1', { id: 'RC-1', rowVersion: '5', status: 'active' });

    const result = await repo.commitRetire({
      ruleRevision: { id: 'RR-1', expectedVersion: '3' },
      ruleControl: { id: 'RC-1', expectedVersion: '5' },
    });

    expect(result).toMatchObject({
      ok: true,
      ruleRevision: { id: 'RR-1', rowVersion: '4' },
      ruleControl: { id: 'RC-1', rowVersion: '6' },
    });

    const rev = await store.get<{ rowVersion: string }>(KIND_RULE_DEF, 'RR-1');
    const ctrl = await store.get<{ rowVersion: string }>(KIND_RULE_CTRL, 'RC-1');
    expect(rev?.doc.rowVersion).toBe('4');
    expect(ctrl?.doc.rowVersion).toBe('6');
  });

  it('修订版本过期：返回 RULE_REVISION_VERSION_CONFLICT，控制版本不动', async () => {
    await store.insert(KIND_RULE_DEF, 'RR-2', { id: 'RR-2', rowVersion: '3', status: 'draft' });
    await store.insert(KIND_RULE_CTRL, 'RC-2', { id: 'RC-2', rowVersion: '5', status: 'active' });

    const result = await repo.commitRetire({
      ruleRevision: { id: 'RR-2', expectedVersion: '2' },
      ruleControl: { id: 'RC-2', expectedVersion: '5' },
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'RULE_REVISION_VERSION_CONFLICT',
      objectId: 'RR-2',
    });

    const ctrl = await store.get<{ rowVersion: string }>(KIND_RULE_CTRL, 'RC-2');
    expect(ctrl?.doc.rowVersion).toBe('5');
  });

  it('控制版本过期：返回 RULE_CONTROL_VERSION_CONFLICT，修订版本回滚', async () => {
    await store.insert(KIND_RULE_DEF, 'RR-3', { id: 'RR-3', rowVersion: '3', status: 'draft' });
    await store.insert(KIND_RULE_CTRL, 'RC-3', { id: 'RC-3', rowVersion: '5', status: 'active' });

    const result = await repo.commitRetire({
      ruleRevision: { id: 'RR-3', expectedVersion: '3' },
      ruleControl: { id: 'RC-3', expectedVersion: '4' },
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'RULE_CONTROL_VERSION_CONFLICT',
      objectId: 'RC-3',
    });

    const rev = await store.get<{ rowVersion: string }>(KIND_RULE_DEF, 'RR-3');
    expect(rev?.doc.rowVersion).toBe('3');
  });

  it('修订不存在：返回 RULE_REVISION_NOT_FOUND', async () => {
    await store.insert(KIND_RULE_CTRL, 'RC-4', { id: 'RC-4', rowVersion: '1', status: 'active' });

    const result = await repo.commitRetire({
      ruleRevision: { id: 'RR-404', expectedVersion: '1' },
      ruleControl: { id: 'RC-4', expectedVersion: '1' },
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'RULE_REVISION_NOT_FOUND',
      objectId: 'RR-404',
    });
  });

  it('控制不存在：返回 RULE_CONTROL_NOT_FOUND', async () => {
    await store.insert(KIND_RULE_DEF, 'RR-5', { id: 'RR-5', rowVersion: '1', status: 'draft' });

    const result = await repo.commitRetire({
      ruleRevision: { id: 'RR-5', expectedVersion: '1' },
      ruleControl: { id: 'RC-404', expectedVersion: '1' },
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'RULE_CONTROL_NOT_FOUND',
      objectId: 'RC-404',
    });
  });

  it('幂等记录：save → get 往返（K1 按 api 分）', async () => {
    const record: StoredIdempotencyRecord = {
      fingerprint: 'f'.repeat(64),
      response: {
        status: 'completed',
        receipt: {
          receiptId: 'rcpt-1',
          commandCode: 'rule.retireFuture',
          idempotencyKey: 'idem-rf-1',
          completedAt: NOW.toISOString(),
          resultKind: 'native_retireFuture_completed',
          replayed: false,
          affectedObjects: [],
        },
        result: {
          ruleRevision: { id: 'RR-1', rowVersion: '4' },
          ruleControl: { id: 'RC-1', rowVersion: '6' },
        },
      },
    };

    await repo.saveIdempotency('idem-rf-1', record);
    expect(await repo.getIdempotency('idem-rf-1')).toEqual(record);
    expect(await repo.getIdempotency('idem-none')).toBeUndefined();
  });

  it('类型上满足 RetireFutureRepo（方法齐全）', () => {
    const keys = Object.keys(repo).sort();
    expect(keys).toEqual(['commitRetire', 'getIdempotency', 'saveIdempotency']);
  });
});
