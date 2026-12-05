#!/usr/bin/env node
/**
 * preflight-db.mjs —— 起服前校验「这个库到底能不能支撑页面」
 *
 * 为什么需要它（2026-12-04 真实事故）：
 *   仓库没有 .env，后端连哪个库只由 MES_DATABASE_URL 决定。
 *   我从一份文档里抄了 `mes_shard_01_test` 就起服——端口通了、/api 有响应，
 *   看起来一切正常，但一打业务接口就 `42P01 relation "sales_order" does not exist`，
 *   整批页面 500。**端口通 ≠ 库对**，必须查表。
 *
 * 用法：
 *   node scripts/preflight-db.mjs                       # 校验 MES_DATABASE_URL / DATABASE_URL
 *   node scripts/preflight-db.mjs --dsn postgres://...  # 校验指定库
 *   node scripts/preflight-db.mjs --scan                # 扫一遍常见候选库，告诉你哪个合格
 *
 * 退出码：0 = 通过；1 = 缺表；2 = 连不上；3 = 没有 DSN
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');

/** 页面（page/*.page.ts）真正依赖的基础表：缺一张就会有一批页面 500 */
const REQUIRED_TABLES = ['records_data', 'sales_order'];

const CANDIDATES = ['mes_911_ddl_probe', 'mes_shard_01', 'mes_shard_01_test'];
/** 演练库数据所在租户；开发租户默认值是 2222…，两者不一致时页面会大面积空表 */
const DEFAULT_TENANT = '11111111-1111-4111-8111-111111111111';
const DEFAULT_DSN = 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01'; // 2026-12-06 起默认正式库（导入完成、双验收全绿）

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(name);

async function checkTables(dsn, tenantId) {
  const client = new Client({ connectionString: dsn, connectionTimeoutMillis: 4000 });
  await client.connect();
  try {
    const { rows } = await client.query(
      `select t as name, to_regclass('public.' || t) is not null as ok from unnest($1::text[]) as t`,
      [REQUIRED_TABLES],
    );
    const { rows: dbRow } = await client.query('select current_database() as db');
    // 租户校验：表在 ≠ 数据在。开发租户默认 2222… 与演练库数据（1111…）不一致时，
    // 接口能通、按租户过滤的页面却全空——比 500 更难发现，必须在这里拦。
    let tenant = null;
    if (tenantId) {
      const { rows: t } = await client.query(
        `select count(*)::text n from records_data where tenant_id = $1`,
        [tenantId],
      );
      tenant = { id: tenantId, rows: Number(t[0]?.n ?? 0) };
    }
    return { db: dbRow[0]?.db, tables: rows, tenant };
  } finally {
    await client.end();
  }
}

const MIN_TENANT_ROWS = 1000;

function verdict(dsn, result) {
  const missing = result.tables.filter((t) => !t.ok).map((t) => t.name);
  // 租户数据量过少 → 视为不可用（页面会大面积空表）
  if (missing.length === 0 && result.tenant && result.tenant.rows < MIN_TENANT_ROWS) {
    console.log(
      `❌ ${result.db} 表齐了，但租户 ${result.tenant.id} 只有 ${result.tenant.rows} 行 records_data`,
    );
    console.log(`   典型原因：DEV_TENANT_ID 用了默认的测试租户 2222…，而数据在 1111… 下。`);
    console.log(`   处置：export DEV_TENANT_ID=11111111-1111-4111-8111-111111111111`);
    return false;
  }
  if (missing.length === 0) {
    const t = result.tenant ? `，租户 ${result.tenant.id.slice(0, 8)}… 有 ${result.tenant.rows.toLocaleString()} 行` : '';
    console.log(`✅ ${result.db} 合格（${REQUIRED_TABLES.join(', ')} 都在${t}）`);
    return true;
  }
  console.log(`❌ ${result.db} 不可用：缺 ${missing.join(', ')}`);
  console.log(`   DSN: ${dsn}`);
  console.log('   这个库能连上、/api 也可能有响应，但页面会 500（42P01）。换库，别硬用。');
  return false;
}

async function main() {
  if (has('--scan')) {
    console.log('== 扫描候选库 ==');
    const ok = [];
    for (const db of CANDIDATES) {
      const dsn = `postgres://mrpmes@127.0.0.1:5432/${db}`;
      try {
        const r = await checkTables(dsn, process.env.DEV_TENANT_ID ?? DEFAULT_TENANT);
        if (verdict(dsn, r)) ok.push(db);
      } catch (e) {
        console.log(`⚪ ${db} 不可连（${String(e.message).slice(0, 60)}）`);
      }
    }
    if (ok.length === 0) {
      console.error('\n✗ 没有任何候选库合格，先确认 PG 起来且数据已灌。');
      process.exit(1);
    }
    console.log(`\n合格库：${ok.join(', ')}`);
    console.log(`建议：export MES_DATABASE_URL=postgres://mrpmes@127.0.0.1:5432/${ok[0]}`);
    return;
  }

  const dsn = arg('--dsn') ?? process.env.MES_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_DSN;
  const tenantId = arg('--tenant') ?? process.env.DEV_TENANT_ID ?? DEFAULT_TENANT;
  if (!dsn) {
    console.error('✗ 没有 MES_DATABASE_URL / DATABASE_URL，也没传 --dsn');
    process.exit(3);
  }
  if (!process.env.MES_DATABASE_URL && !process.env.DATABASE_URL && !arg('--dsn')) {
    console.log(`（未设置 MES_DATABASE_URL，按约定默认用 ${DEFAULT_DSN}）`);
  }
  try {
    const r = await checkTables(dsn, tenantId);
    process.exit(verdict(dsn, r) ? 0 : 1);
  } catch (e) {
    console.error(`✗ 连不上库：${String(e.message).slice(0, 120)}`);
    console.error('  先确认 PostgreSQL 在 127.0.0.1:5432，再跑一次。');
    process.exit(2);
  }
}

main();
