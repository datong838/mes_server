/**
 * json-store.test.ts —— records_data 原语的真库门禁。
 *
 * 只连测试库（库名必须以 `_test` 结尾），用固定夹具租户，不碰生产数据。
 * 覆盖的重点是「并发与时间戳」——这两处出错不会报错，只会静默丢更新：
 *   · cas 版本不匹配必须返回 undefined（不重试、不覆盖）
 *   · 两个并发 cas 只能有一个成功
 *   · put/cas 不得改 created_at
 *   · 租户之间读不到对方的记录
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createJsonStore, resolveRecordKey } from './json-store.js';
import { PgRepoError } from './pg-repo.contract.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';

const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[json-store.test] 拒绝运行：${DB_NAME} 不是测试库（库名须以 _test 结尾）`);
}

/** 夹具租户（由 setup-test-db.ts 播种），测试不删它。 */
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
/** 隔离测试用的临时租户，跑完删掉。 */
const OTHER_TENANT = '88888888-8888-4888-8888-888888888888';

/** 每次运行用独立的 kind，避免与其它测试/历史数据互踩。 */
const RUN = `t${Date.now()}`;
const KIND = `test.jsonstore.${RUN}`;

let pool: Pool;
/** 可控时钟：验证 created_at 用的是注入时间而不是库里的 now()。 */
let nowValue = new Date('2025-01-02T03:04:05.000Z');

function storeFor(tenantId: string) {
  return createJsonStore({ db: pool, tenantId, now: () => nowValue });
}

describe('JsonStore（真库）', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    await pool.query(
      `insert into auth.tenant (tenant_id, name, status) values ($1,'json-store-other','active')
       on conflict (tenant_id) do update set status='active'`,
      [OTHER_TENANT],
    );
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(`delete from records_data where kind like $1`, [`test.jsonstore.${RUN}%`]);
      await pool.query('delete from auth.tenant where tenant_id = $1', [OTHER_TENANT]);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query(`delete from records_data where kind = $1`, [KIND]);
    nowValue = new Date('2025-01-02T03:04:05.000Z');
  });

  it('put 新建 → version 1，get 能读回同一份 doc', async () => {
    const s = storeFor(TENANT_ID);
    const v = await s.put(KIND, 'k1', { id: 'k1', name: '甲' });
    expect(v).toBe(1);

    const got = await s.get<{ id: string; name: string }>(KIND, 'k1');
    expect(got?.version).toBe(1);
    expect(got?.doc).toEqual({ id: 'k1', name: '甲' });
  });

  it('put 二次 → version 递增，created_at 不变、updated_at 更新', async () => {
    const s = storeFor(TENANT_ID);
    await s.put(KIND, 'k1', { id: 'k1', v: 1 });
    const first = await s.get(KIND, 'k1');

    nowValue = new Date('2025-01-02T04:00:00.000Z');
    const v2 = await s.put(KIND, 'k1', { id: 'k1', v: 2 });
    const second = await s.get(KIND, 'k1');

    expect(v2).toBe(2);
    expect(second?.doc).toEqual({ id: 'k1', v: 2 });
    expect(second?.createdAt).toEqual(first?.createdAt);
    expect(second?.updatedAt.getTime()).toBeGreaterThan(first!.updatedAt.getTime());
  });

  it('insert 重复 → RECORD_ALREADY_EXISTS（不是静默覆盖）', async () => {
    const s = storeFor(TENANT_ID);
    await s.insert(KIND, 'k1', { id: 'k1' });
    await expect(s.insert(KIND, 'k1', { id: 'k1' })).rejects.toBeInstanceOf(PgRepoError);
    await expect(s.insert(KIND, 'k1', { id: 'k1' })).rejects.toMatchObject({ code: 'RECORD_ALREADY_EXISTS' });
  });

  it('patch 版本匹配 → 写回；版本不匹配 → undefined 且数据不动', async () => {
    const s = storeFor(TENANT_ID);
    await s.put(KIND, 'k1', { id: 'k1', n: 1, version: '7' });

    const ok = await s.patch<{ n: number; version: string }>(KIND, 'k1', '7', (cur) => ({
      ...cur, n: 2, version: '8',
    }));
    expect(ok).toEqual({ id: 'k1', n: 2, version: '8' });

    const stale = await s.patch<{ n: number; version: string }>(KIND, 'k1', '7', (cur) => ({
      ...cur, n: 999, version: '99',
    }));
    expect(stale).toBeUndefined();

    const got = await s.get<{ n: number; version: string }>(KIND, 'k1');
    expect(got?.doc).toEqual({ id: 'k1', n: 2, version: '8' });
    expect(got?.version).toBe(2); // 行版本（内部修订号）
  });

  it('两个并发 patch 抢同一个业务版本：只有一个成功（不静默双写）', async () => {
    const s = storeFor(TENANT_ID);
    await s.put(KIND, 'race', { id: 'race', winner: '', version: '1' });

    const [a, b] = await Promise.all([
      s.patch<{ winner: string; version: string }>(KIND, 'race', '1', (c) => ({ ...c, winner: 'A', version: '2' })),
      s.patch<{ winner: string; version: string }>(KIND, 'race', '1', (c) => ({ ...c, winner: 'B', version: '2' })),
    ]);

    const okCount = [a, b].filter((x) => x !== undefined).length;
    expect(okCount).toBe(1);
    const got = await s.get<{ winner: string; version: string }>(KIND, 'race');
    expect(got?.doc.version).toBe('2');
    expect(['A', 'B']).toContain(got?.doc.winner);
  });

  it('patch：读-打补丁-写回，且不丢其它字段（K2 的正确写法）', async () => {
    const s = storeFor(TENANT_ID);
    // 模拟另一个 api 先写了 retiredAt
    await s.put(KIND, 'mold-1', { id: 'mold-1', status: 'UNQUALIFIED', retiredAt: '2025-01-01', version: '3' });

    const out = await s.patch<Record<string, unknown>>(KIND, 'mold-1', '3', (cur) => ({
      ...cur,
      status: 'QUALIFIED', // 只改自己的字段
      version: '4',
    }));
    expect(out?.['version']).toBe('4');

    const got = await s.get<Record<string, unknown>>(KIND, 'mold-1');
    expect(got?.doc['status']).toBe('QUALIFIED');
    expect(got?.doc['retiredAt']).toBe('2025-01-01'); // 别的 api 写的字段仍在
  });

  it('patch 版本不匹配 → undefined，不产生半更新', async () => {
    const s = storeFor(TENANT_ID);
    await s.put(KIND, 'k1', { id: 'k1', a: 1, version: '1' });
    await s.put(KIND, 'k1', { id: 'k1', a: 2, version: '2' }); // 业务版本到 2

    const out = await s.patch<{ a: number; version: string }>(KIND, 'k1', '1', (cur) => ({ ...cur, a: 3, version: '9' }));
    expect(out).toBeUndefined();
    expect((await s.get<{ a: number }>(KIND, 'k1'))?.doc.a).toBe(2);
  });

  it('list / has / count / remove', async () => {
    const s = storeFor(TENANT_ID);
    await s.put(KIND, 'a', { id: 'a' });
    await s.put(KIND, 'b', { id: 'b' });

    expect(await s.count(KIND)).toBe(2);
    expect((await s.list(KIND)).map((r) => r.key)).toEqual(['a', 'b']);
    expect(await s.has(KIND, 'a')).toBe(true);
    expect(await s.has(KIND, 'zzz')).toBe(false);
    expect(await s.remove(KIND, 'a')).toBe(true);
    expect(await s.remove(KIND, 'a')).toBe(false);
    expect(await s.count(KIND)).toBe(1);
  });

  it('租户隔离：同 kind 同 key，两个租户各读自己的', async () => {
    const a = storeFor(TENANT_ID);
    const b = storeFor(OTHER_TENANT);
    await a.put(KIND, 'shared-key', { owner: 'A' });
    await b.put(KIND, 'shared-key', { owner: 'B' });

    expect((await a.get<{ owner: string }>(KIND, 'shared-key'))?.doc.owner).toBe('A');
    expect((await b.get<{ owner: string }>(KIND, 'shared-key'))?.doc.owner).toBe('B');
    expect(await a.count(KIND)).toBe(1);
    expect(await b.count(KIND)).toBe(1);
  });

  it('created_at 用注入时钟，不是库里的 now()', async () => {
    const s = storeFor(TENANT_ID);
    const t = new Date('2025-06-07T08:09:10.000Z');
    nowValue = t;
    await s.put(KIND, 'clock', { id: 'clock' });
    const got = await s.get(KIND, 'clock');
    expect(got?.createdAt.toISOString()).toBe(t.toISOString());
  });

  it('resolveRecordKey 按候选顺序取，取不到显性失败', () => {
    expect(resolveRecordKey({ id: 'x' }, ['id'])).toBe('x');
    expect(resolveRecordKey({ moldId: 'm1' }, ['id', 'moldId'])).toBe('m1');
    expect(() => resolveRecordKey({ name: 'n' }, ['id', 'moldId'])).toThrow(/REPO_KEY_UNRESOLVED|cannot resolve/);
  });
});
