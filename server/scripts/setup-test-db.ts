#!/usr/bin/env tsx
/**
 * setup-test-db.ts —— 建/更新**测试环境夹具**（永不碰生产数据）。
 *
 * 三层夹具里本脚本负责「环境层」（方案 §1.5）：
 *   ① 2 个测试分片库：mes_shard_01_test / mes_shard_02_test
 *   ② 2 个测试租户：2222…（→分片1）/ 3333…（→分片2）
 *   ③ 测试控制面：在分片1库的 shard_control 里登记 2 个分片 + 2 条路由
 * 业务夹具与冲突夹具由各卡测试自己造，不在本脚本。
 *
 * 结构同源：与生产跑同一批 SQL（db/control + db/shard + db/migrations）。
 * 数据自造：不导入任何生产数据。
 *
 * 两个测试租户是**分片验收的夹具**，不是数据模型——生产库永远只有旭德铝制品 1 个租户。
 *
 * 用法：tsx scripts/setup-test-db.ts
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyDir, connect, controlUrl, ensureDatabase, ensureLedger, shardUrl } from './lib/db-boot.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DB = join(HERE, '..', 'db');

/** 测试分片布局：两个库、两个租户，各占一片。 */
export const TEST_SHARDS = [
  { shardId: 'shard-01-test', db: 'mes_shard_01_test', tenantId: '22222222-2222-4222-8222-222222222222', tenantName: '测试租户A' },
  { shardId: 'shard-02-test', db: 'mes_shard_02_test', tenantId: '33333333-3333-4333-8333-333333333333', tenantName: '测试租户B' },
] as const;

/** 兼容既有测试引用（auth.test.ts 用第一个租户）。 */
export const TEST_TENANT_ID = TEST_SHARDS[0].tenantId;

async function main(): Promise<void> {
  for (const s of TEST_SHARDS) {
    if (!s.db.endsWith('_test')) throw new Error(`测试库名必须以 _test 结尾：${s.db}`);
  }
  const u = new URL(controlUrl());
  const host = u.hostname;
  const port = Number(u.port || 5432);

  // CREATE DATABASE 不能连目标库；用中性的 postgres 库，不碰生产控制面
  const admin = await connect(shardUrl(host, port, 'postgres'));
  try {
    for (const s of TEST_SHARDS) {
      const created = await ensureDatabase(admin, s.db);
      console.log(`测试库 ${s.db}：${created ? '已创建' : '已存在'}`);
    }
  } finally {
    await admin.end();
  }

  // 每个测试库：同一批 DDL + 自己的身份 / 栅栏 / 租户
  for (const s of TEST_SHARDS) {
    const c = await connect(shardUrl(host, port, s.db));
    try {
      await ensureLedger(c);
      const ctl = await applyDir(c, join(DB, 'control'), 'control');
      const sh = await applyDir(c, join(DB, 'shard'), 'shard');
      const mg = await applyDir(c, join(DB, 'migrations'), 'migrations');
      console.log(`${s.db}：control ${ctl} + shard ${sh} + migrations ${mg} 个新版本`);

      await c.query(
        `insert into local_shard_identity (shard_id, shard_name) values ($1,$1)
         on conflict (shard_id) do nothing`,
        [s.shardId],
      );
      await c.query(
        `insert into tenant_write_fence (tenant_id, shard_id, route_epoch, fence_state)
         values ($1,$2,1,'active')
         on conflict (tenant_id) do update
           set shard_id = excluded.shard_id, fence_state = 'active', updated_at = now()`,
        [s.tenantId, s.shardId],
      );
      await c.query(
        `insert into auth.tenant (tenant_id, name, status) values ($1,$2,'active')
         on conflict (tenant_id) do update set name = excluded.name, status = 'active'`,
        [s.tenantId, s.tenantName],
      );
      console.log(`  租户 ${s.tenantName}（${s.tenantId.slice(0, 8)}…）→ ${s.shardId}`);
    } finally {
      await c.end();
    }
  }

  // 测试控制面：统一登记在分片1库的 shard_control（生产控制面保持干净）
  const ctl = await connect(shardUrl(host, port, TEST_SHARDS[0].db));
  try {
    for (const s of TEST_SHARDS) {
      await ctl.query(
        `insert into shard_control.platform_tenant (tenant_id, tenant_code, display_name, status)
         values ($1,$2,$3,'active')
         on conflict (tenant_id) do update
           set display_name = excluded.display_name, status = 'active', updated_at = now()`,
        [s.tenantId, s.shardId, s.tenantName],
      );
      await ctl.query(
        `insert into shard_control.database_shard (shard_id, shard_name, host, port, db_name, role, status)
         values ($1,$1,$2,$3,$4,'primary','active')
         on conflict (shard_id) do update
           set host = excluded.host, port = excluded.port, db_name = excluded.db_name,
               status = 'active', updated_at = now()`,
        [s.shardId, host, port, s.db],
      );
      await ctl.query(
        `insert into shard_control.tenant_route (tenant_id, shard_id, route_epoch, fence_state, is_primary)
         values ($1,$2,1,'active',true)
         on conflict (tenant_id) do update
           set shard_id = excluded.shard_id, fence_state = 'active',
               is_primary = true, updated_at = now()`,
        [s.tenantId, s.shardId],
      );
    }
    console.log(`测试控制面：${TEST_SHARDS.length} 个分片 + ${TEST_SHARDS.length} 条路由已登记（在 ${TEST_SHARDS[0].db}.shard_control）`);
  } finally {
    await ctl.end();
  }

  console.log('测试环境夹具就绪（未注册到生产控制面，生产数据不受影响）');
}

main().catch((e) => {
  console.error('测试环境初始化失败：', (e as Error).message);
  process.exit(1);
});
