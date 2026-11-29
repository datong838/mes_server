#!/usr/bin/env tsx
/**
 * setup-test-db.ts —— 建/更新**测试库**（永不碰生产库）。
 *
 * 生产只有一个租户、一套真实数据；测试必须物理隔离，所以在独立库里跑：
 *   mes_shard_01_test   ← 本脚本维护
 *   mes_shard_01        ← 生产，本脚本只读库名存在性，绝不写入
 *
 * 测试库**不注册到 shard_control**（生产控制面保持干净），测试直接连它。
 *
 * 用法：tsx scripts/setup-test-db.ts
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyDir, connect, controlUrl, ensureDatabase, ensureLedger, shardUrl } from './lib/db-boot.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DB = join(HERE, '..', 'db');

const TEST_DB = process.env.MES_TEST_DB_NAME ?? 'mes_shard_01_test';
/** 固定测试租户（唯一一个），与生产租户 id 不同，避免误触生产数据。 */
export const TEST_TENANT_ID = '22222222-2222-4222-8222-222222222222';

async function main(): Promise<void> {
  if (!TEST_DB.endsWith('_test')) {
    throw new Error(`测试库名必须以 _test 结尾，当前：${TEST_DB}`);
  }
  const control = await connect(controlUrl());
  try {
    const created = await ensureDatabase(control, TEST_DB);
    console.log(`测试库 ${TEST_DB}：${created ? '已创建' : '已存在'}`);

    const u = new URL(controlUrl());
    const test = await connect(shardUrl(u.hostname, Number(u.port || 5432), TEST_DB));
    try {
      await ensureLedger(test);
      // 控制面表也建在测试库里：分片解析（sr-01）要查 shard_control，
      // 若连生产控制面跑测试就是往生产写测试数据。
      const ctl = await applyDir(test, join(DB, 'control'), 'control');
      const a = await applyDir(test, join(DB, 'shard'), 'shard');
      const b = await applyDir(test, join(DB, 'migrations'), 'migrations');
      console.log(`测试库结构：control ${ctl} + shard ${a} + migrations ${b} 个新版本`);

      // 固定测试租户：records_data.tenant_id 有外键，没有租户则任何写入都失败。
      // 只建这一个（生产也只有旭德铝制品一个租户，不造多租户模型）。
      await test.query(
        `insert into auth.tenant (tenant_id, name, status)
         values ($1, '测试租户', 'active')
         on conflict (tenant_id) do update set status = 'active'`,
        [TEST_TENANT_ID],
      );
      console.log(`测试租户：${TEST_TENANT_ID}`);
    } finally {
      await test.end();
    }
  } finally {
    await control.end();
  }
  console.log('测试库就绪（未注册到控制面，生产数据不受影响）');
}

main().catch((e) => {
  console.error('测试库初始化失败：', (e as Error).message);
  process.exit(1);
});
