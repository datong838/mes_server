/**
 * router.test.ts —— 分片解析的真库门禁（sr-01）。
 *
 * 覆盖 7 个错误码 + 两条缓存纪律：
 *   · 路由缓存命中时不再打控制面
 *   · **栅栏不缓存**：fence 置 fenced 必须立刻生效（迁移期防双写的唯一开关）
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { asExecutor, createRouteResolver, RouteResolveError } from './router.js';

const DB_URL = process.env.MES_TEST_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01_test';
const DB_NAME = (() => {
  try { return new URL(DB_URL).pathname.replace(/^\//, ''); } catch { return ''; }
})();
if (!DB_NAME.endsWith('_test')) {
  throw new Error(`[router.test] 拒绝运行：${DB_NAME} 不是测试库`);
}

const TENANT_A = '22222222-2222-4222-8222-222222222222';
const TENANT_B = '33333333-3333-4333-8333-333333333333';

let pool: Pool;
/** 租户 B 所在分片（fence 是分片本地表，不在控制面库里）。 */
let poolShard2: Pool;
/** 统计控制面查询次数，用于验证缓存。 */
let controlQueries = 0;

function makeResolver(ttlMs = 30_000) {
  return createRouteResolver({
    control: {
      query: async (sql, params) => {
        controlQueries += 1;
        return asExecutor(pool).query(sql, params);
      },
    },
    // 栅栏是**分片本地表**：按 shardId 路由到各自的分片库
    fenceFor: (shardId) => asExecutor(shardId === 'shard-02-test' ? poolShard2 : pool),
    ttlMs,
  });
}

async function setTenantStatus(tenantId: string, status: string): Promise<void> {
  await pool.query(`update shard_control.platform_tenant set status = $2 where tenant_id = $1`,
    [tenantId, status]);
}

async function setFence(tenantId: string, patch: { fenceState?: string; shardId?: string; epoch?: number }): Promise<void> {
  const sets: string[] = [];
  const vals: unknown[] = [tenantId];
  if (patch.fenceState !== undefined) { vals.push(patch.fenceState); sets.push(`fence_state = $${vals.length}`); }
  if (patch.shardId !== undefined) { vals.push(patch.shardId); sets.push(`shard_id = $${vals.length}`); }
  if (patch.epoch !== undefined) { vals.push(patch.epoch); sets.push(`route_epoch = $${vals.length}`); }
  if (sets.length === 0) return;
  await pool.query(`update tenant_write_fence set ${sets.join(', ')}, updated_at = now() where tenant_id = $1`, vals);
}

async function expectRouteError(fn: () => Promise<unknown>, code: string): Promise<void> {
  await expect(fn()).rejects.toBeInstanceOf(RouteResolveError);
  await expect(fn()).rejects.toMatchObject({ code });
}

describe('路由解析（真库）', () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 4 });
    const shard2Url = DB_URL.replace(/mes_shard_01_test/, 'mes_shard_02_test');
    poolShard2 = new Pool({ connectionString: shard2Url, max: 2 });
  });

  afterAll(async () => {
    // 恢复夹具，避免污染其它测试
    await setTenantStatus(TENANT_A, 'active').catch(() => undefined);
    await setFence(TENANT_A, { fenceState: 'active', shardId: 'shard-01-test', epoch: 1 }).catch(() => undefined);
    if (pool) await pool.end();
    if (poolShard2) await poolShard2.end();
  });

  beforeEach(async () => {
    controlQueries = 0;
    await setTenantStatus(TENANT_A, 'active');
    await setFence(TENANT_A, { fenceState: 'active', shardId: 'shard-01-test', epoch: 1 });
  });

  afterEach(async () => {
    await setTenantStatus(TENANT_A, 'active');
    await setFence(TENANT_A, { fenceState: 'active', shardId: 'shard-01-test', epoch: 1 });
  });

  it('正常解析：租户 A → shard-01-test，可写', async () => {
    const r = await makeResolver().resolve({ tenantId: TENANT_A, requireWritable: true });
    expect(r.shardId).toBe('shard-01-test');
    expect(r.dbName).toBe('mes_shard_01_test');
    expect(r.routeEpoch).toBe(1);
    expect(r.writable).toBe(true);
  });

  it('INVALID_INPUT：空 tenantId', async () => {
    await expectRouteError(() => makeResolver().resolve({ tenantId: '  ' }), 'INVALID_INPUT');
  });

  it('ROUTE_NOT_FOUND：租户没有 primary 路由', async () => {
    await expectRouteError(
      () => makeResolver().resolve({ tenantId: '00000000-0000-4000-8000-000000000000' }),
      'ROUTE_NOT_FOUND',
    );
  });

  it('TENANT_INACTIVE：租户 suspended', async () => {
    await setTenantStatus(TENANT_A, 'suspended');
    await expectRouteError(() => makeResolver().resolve({ tenantId: TENANT_A }), 'TENANT_INACTIVE');
  });

  it('EPOCH_MISMATCH：expectedEpoch 不符（缓存期跨 epoch 写错的兜底）', async () => {
    await expectRouteError(
      () => makeResolver().resolve({ tenantId: TENANT_A, expectedEpoch: 99 }),
      'EPOCH_MISMATCH',
    );
  });

  it('FENCE_NOT_ACTIVE：栅栏 fenced → 写被拒，读仍可但 writable=false', async () => {
    await setFence(TENANT_A, { fenceState: 'fenced' });
    const resolver = makeResolver();

    // 读：不报错，但明确告知不可写
    const read = await resolver.resolve({ tenantId: TENANT_A });
    expect(read.writable).toBe(false);
    expect(read.fenceState).toBe('fenced');

    // 写：直接拒绝
    await expectRouteError(
      () => resolver.resolve({ tenantId: TENANT_A, requireWritable: true }),
      'FENCE_NOT_ACTIVE',
    );
  });

  it('EPOCH_MISMATCH：栅栏指向别的分片', async () => {
    await setFence(TENANT_A, { shardId: 'shard-02-test' });
    await expectRouteError(() => makeResolver().resolve({ tenantId: TENANT_A }), 'EPOCH_MISMATCH');
  });

  it('EPOCH_MISMATCH：栅栏 epoch 与路由不一致', async () => {
    await setFence(TENANT_A, { epoch: 7 });
    await expectRouteError(() => makeResolver().resolve({ tenantId: TENANT_A }), 'EPOCH_MISMATCH');
  });

  it('SHARD_UNAVAILABLE：分片 offline 时写被拒', async () => {
    await pool.query(`update shard_control.database_shard set status = 'offline' where shard_id = 'shard-01-test'`);
    try {
      const resolver = makeResolver();
      // 读请求不因分片 offline 报错，但 writable=false
      expect((await resolver.resolve({ tenantId: TENANT_A })).writable).toBe(false);
      await expectRouteError(
        () => resolver.resolve({ tenantId: TENANT_A, requireWritable: true }),
        'SHARD_UNAVAILABLE',
      );
    } finally {
      await pool.query(`update shard_control.database_shard set status = 'active' where shard_id = 'shard-01-test'`);
    }
  });

  it('缓存：30s 内第二次解析不再查控制面；invalidate 后重新查', async () => {
    const resolver = makeResolver(30_000);
    await resolver.resolve({ tenantId: TENANT_A });
    const afterFirst = controlQueries;
    await resolver.resolve({ tenantId: TENANT_A });
    expect(controlQueries).toBe(afterFirst); // 命中缓存，未再查

    resolver.invalidate(TENANT_A);
    await resolver.resolve({ tenantId: TENANT_A });
    expect(controlQueries).toBeGreaterThan(afterFirst);
  });

  it('缓存不缓存栅栏：fence 翻转后立刻生效（不等 TTL）', async () => {
    const resolver = makeResolver(60_000);
    expect((await resolver.resolve({ tenantId: TENANT_A })).writable).toBe(true);

    await setFence(TENANT_A, { fenceState: 'fenced' });
    const after = await resolver.resolve({ tenantId: TENANT_A });
    expect(after.writable).toBe(false); // 路由仍在缓存里，但栅栏是现查的
  });

  it('租户 B 解析到 shard-02-test（分片真的分开）', async () => {
    const r = await makeResolver().resolve({ tenantId: TENANT_B, requireWritable: true });
    expect(r.shardId).toBe('shard-02-test');
    expect(r.dbName).toBe('mes_shard_02_test');
    expect(r.writable).toBe(true); // 栅栏从 shard-02 自己的库读到
  });
});
