#!/usr/bin/env tsx
/**
 * migrate.ts —— M3 迁移入口（控制面 + 逐分片），幂等。
 *
 * 顺序（依赖决定）：控制面 → 读分片列表 → 每分片（shard 本地表 → auth → 业务表）
 * auth 必须在业务表之前：records_data.tenant_id 外键指向 auth.tenant。
 *
 * 用法：CONTROL_DATABASE_URL=... tsx scripts/migrate.ts
 * 连跑两次必须不报错（验收 1）
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyDir, connect, controlUrl, ensureLedger, shardUrl } from './lib/db-boot.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DB = join(HERE, '..', 'db');

interface ShardRow { shard_id: string; host: string; port: number; db_name: string }

async function main(): Promise<void> {
  const control = await connect(controlUrl());
  console.log(`控制面：${controlUrl().replace(/:[^:@/]*@/, ':***@')}`);
  try {
    await ensureLedger(control);
    const n = await applyDir(control, join(DB, 'control'), 'control');
    console.log(`控制面迁移：${n} 个新版本`);

    const shards = await control.query<ShardRow>(
      `select shard_id, host, port, db_name
         from shard_control.database_shard
        where status = 'active' and role = 'primary'
        order by shard_id`,
    );
    if (shards.rowCount === 0) {
      console.log('⚠ 无 active primary 分片 —— 先跑 scripts/seed.ts');
      return;
    }

    for (const s of shards.rows) {
      const c = await connect(shardUrl(s.host, Number(s.port), s.db_name));
      try {
        await ensureLedger(c);
        const a = await applyDir(c, join(DB, 'shard'), 'shard');
        const b = await applyDir(c, join(DB, 'migrations'), 'migrations');
        console.log(`分片 ${s.shard_id}（${s.db_name}）：shard ${a} + migrations ${b} 个新版本`);
      } finally {
        await c.end();
      }
    }
  } finally {
    await control.end();
  }
  console.log('迁移完成');
}

main().catch((e) => {
  console.error('迁移失败：', (e as Error).message);
  process.exit(1);
});
