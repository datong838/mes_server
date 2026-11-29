#!/usr/bin/env tsx
/**
 * seed.ts —— M3 播种（幂等，可重复跑）。
 *
 * 一次完成：
 *   1. 控制面表 + 分片库（mes_shard_01 不存在则建）
 *   2. 控制面：dev 租户 + shard-01 注册 + 租户路由（epoch 1，fence active）
 *   3. 分片内：本地表 + auth 表 + 业务表（复用迁移逻辑）
 *   4. 分片内数据：local_shard_identity / tenant_write_fence / auth.tenant / admin 凭证
 *
 * 注意：dev 租户的 tenant_id 是固定 uuid，控制面 platform_tenant 与分片 auth.tenant 用同一个值。
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { applyDir, connect, controlUrl, ensureDatabase, ensureLedger, shardUrl } from './lib/db-boot.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DB = join(HERE, '..', 'db');

// 生产只有一个租户：旭德铝制品。不造「开发租户」这类并不存在的实体。
const DEV_TENANT_ID = '11111111-1111-4111-8111-111111111111';
const DEV_TENANT_CODE = 'xude';
const DEV_TENANT_NAME = '旭德铝制品';
const SHARD_ID = 'shard-01';
const SHARD_DB = 'mes_shard_01';
const ADMIN_USERNAME = 'admin';
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD ?? 'admin12345';

async function main(): Promise<void> {
  const control = await connect(controlUrl());
  try {
    await ensureLedger(control);
    await applyDir(control, join(DB, 'control'), 'control');

    const created = await ensureDatabase(control, SHARD_DB);
    console.log(`分片库 ${SHARD_DB}：${created ? '已创建' : '已存在'}`);

    // ── 控制面数据（单租户：旭德铝制品）────────────────────────
    await control.query(
      `insert into shard_control.platform_tenant (tenant_id, tenant_code, display_name, status)
       values ($1, $2, $3, 'active')
       on conflict (tenant_id) do update
         set tenant_code = excluded.tenant_code,
             display_name = excluded.display_name,
             status = 'active',
             updated_at = now()`,
      [DEV_TENANT_ID, DEV_TENANT_CODE, DEV_TENANT_NAME],
    );

    const u = new URL(controlUrl());
    await control.query(
      `insert into shard_control.database_shard (shard_id, shard_name, host, port, db_name, role, status)
       values ($1, $1, $2, $3, $4, 'primary', 'active')
       on conflict (shard_id) do update
         set host = excluded.host, port = excluded.port, db_name = excluded.db_name,
             role = 'primary', status = 'active', updated_at = now()`,
      [SHARD_ID, u.hostname, Number(u.port || 5432), SHARD_DB],
    );

    await control.query(
      `insert into shard_control.tenant_route
         (tenant_id, shard_id, route_epoch, fence_state, is_primary)
       values ($1, $2, 1, 'active', true)
       on conflict (tenant_id) do update
         set shard_id = excluded.shard_id,
             route_epoch = shard_control.tenant_route.route_epoch,
             fence_state = 'active',
             is_primary = true,
             updated_at = now()`,
      [DEV_TENANT_ID, SHARD_ID],
    );
    console.log('控制面：旭德铝制品 + shard-01 + 路由已就绪');

    // ── 分片内结构与数据 ──────────────────────────────────────
    const shard = await connect(shardUrl(u.hostname, Number(u.port || 5432), SHARD_DB));
    try {
      await ensureLedger(shard);
      await applyDir(shard, join(DB, 'shard'), 'shard');
      await applyDir(shard, join(DB, 'migrations'), 'migrations');

      await shard.query(
        `insert into local_shard_identity (shard_id, shard_name)
         values ($1, $1) on conflict (shard_id) do nothing`,
        [SHARD_ID],
      );

      await shard.query(
        `insert into tenant_write_fence (tenant_id, shard_id, route_epoch, fence_state)
         values ($1, $2, 1, 'active')
         on conflict (tenant_id) do update
           set shard_id = excluded.shard_id, fence_state = 'active', updated_at = now()`,
        [DEV_TENANT_ID, SHARD_ID],
      );

      await shard.query(
        `insert into auth.tenant (tenant_id, name, status)
         values ($1, $2, 'active')
         on conflict (tenant_id) do update set name = excluded.name, updated_at = now()`,
        [DEV_TENANT_ID, DEV_TENANT_NAME],
      );

      const hash = bcrypt.hashSync(ADMIN_PASSWORD, 10);
      // 冲突目标用业务唯一键 (tenant_id, username)：credential_id 只是内部主键，
      // 租户 code 改名时不应因主键变化而撞唯一约束。
      await shard.query(
        `insert into auth.auth_credential
           (credential_id, tenant_id, username, password_hash, role, status)
         values ($1, $2, $3, $4, 'admin', 'active')
         on conflict (tenant_id, username) do update
           set password_hash = excluded.password_hash,
               role = 'admin',
               status = 'active',
               failed_attempts = 0,
               updated_at = now()`,
        [`cred-${DEV_TENANT_CODE}-${ADMIN_USERNAME}`, DEV_TENANT_ID, ADMIN_USERNAME, hash],
      );
      console.log(`分片内：identity + fence + auth.tenant + admin(${ADMIN_USERNAME}) 已就绪`);
    } finally {
      await shard.end();
    }
  } finally {
    await control.end();
  }
  console.log('播种完成');
}

main().catch((e) => {
  console.error('播种失败：', (e as Error).message);
  process.exit(1);
});
