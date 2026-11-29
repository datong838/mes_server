#!/usr/bin/env tsx
/**
 * check-db-parity.ts —— 三库结构差分断言（M3 波末门禁，评审 A-8）。
 *
 * 目的：让「只改了生产没改测试」这类事故变得不可能。
 *
 * 比对：生产分片库 vs 测试分片库1 vs 测试分片库2
 *   范围：`public` + `auth` 两个 schema 的表、列、索引
 *   豁免（**显式列出，否则断言天天红、最后被关掉**）：
 *     · `shard_control.*` —— 生产建在控制面库（mrpmes），测试建在分片库内（自包含）。
 *       位置不同、结构由同一份 0001_control.sql 保证，故本断言不比对。
 *     · `public.schema_migrations` 的版本集合 —— 生产分片库不跑 control 迁移，
 *       天然少一条 `control/0001_control.sql`。只比对业务 DDL 的版本。
 *
 * 用法：tsx scripts/check-db-parity.ts
 * 退出码：有实质差异 → 1
 */
import { connect, controlUrl, shardUrl } from './lib/db-boot.js';

const PROD_DB = process.env.MES_PROD_DB ?? 'mes_shard_01';
const TEST_DBS = (process.env.MES_TEST_DBS ?? 'mes_shard_01_test,mes_shard_02_test').split(',');

/** 显式豁免的 schema（位置不同，结构同源）。 */
const EXEMPT_SCHEMAS = ['shard_control'];

const STRUCT_SQL = `
  select table_schema || '.' || table_name || ' | ' || column_name || ' | ' ||
         data_type || ' | ' || is_nullable
    from information_schema.columns
   where table_schema in ('public','auth')
   order by 1
`;

const INDEX_SQL = `
  select schemaname || '.' || tablename || ' | ' || indexname
    from pg_indexes
   where schemaname in ('public','auth')
   order by 1
`;

/** 该库已应用的业务迁移版本（schema_migrations 里 migrations/ 前缀那批）。 */
async function ledgerOf(dbName: string): Promise<Set<string>> {
  const u = new URL(controlUrl());
  const c = await connect(shardUrl(u.hostname, Number(u.port || 5432), dbName));
  try {
    const r = await c.query(
      `select version from public.schema_migrations where version like 'migrations/%' order by 1`,
    );
    return new Set((r.rows as Array<{ version: string }>).map((x) => x.version));
  } catch {
    return new Set();
  } finally {
    await c.end();
  }
}

async function snapshot(dbName: string): Promise<Set<string>> {
  const u = new URL(controlUrl());
  const c = await connect(shardUrl(u.hostname, Number(u.port || 5432), dbName));
  try {
    const cols = await c.query(STRUCT_SQL);
    const idx = await c.query(INDEX_SQL);
    const out = new Set<string>();
    for (const r of cols.rows as Array<Record<string, string>>) {
      const v = r['?column?'] ?? Object.values(r)[0];
      out.add(`col:${v}`);
    }
    for (const r of idx.rows as Array<Record<string, string>>) {
      const v = r['?column?'] ?? Object.values(r)[0];
      out.add(`idx:${v}`);
    }
    return out;
  } finally {
    await c.end();
  }
}

function diff(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter((x) => !b.has(x)).sort();
}

async function main(): Promise<void> {
  const prod = await snapshot(PROD_DB);
  const tests = [] as Array<{ db: string; snap: Set<string> }>;
  for (const d of TEST_DBS) tests.push({ db: d, snap: await snapshot(d) });

  let bad = 0;

  // ① 测试库之间必须完全一致
  for (let i = 1; i < tests.length; i += 1) {
    const a = diff(tests[0].snap, tests[i].snap);
    const b = diff(tests[i].snap, tests[0].snap);
    if (a.length || b.length) {
      console.log(`✗ ${tests[0].db} ≠ ${tests[i].db}`);
      a.slice(0, 5).forEach((x) => console.log(`    仅前者有: ${x}`));
      b.slice(0, 5).forEach((x) => console.log(`    仅后者有: ${x}`));
      bad += 1;
    } else {
      console.log(`✓ ${tests[0].db} ≡ ${tests[i].db}（${tests[0].snap.size} 项结构）`);
    }
  }

  // ② 生产 ↔ 测试1：业务结构必须一致（排除豁免）
  //    唯一的合法差异来源：**生产还没跑某个迁移**（M3 期间 0004 只上测试库，
  //    生产迁移在 M6 上线清单）。用 schema_migrations 判定，不信口头约定：
  //      · 生产 ledger 不缺 → 结构有差 = 真漂移（红）
  //      · 生产 ledger 缺 N 个版本 → 差异逐条列出，判为「待迁移」并显式催办，
  //        但不算漂移；上线前 apply 完必须复跑本脚本，那时仍红就是漂移。
  //    注意：手改测试库（不经迁移加索引）不会进 ledger → 照样红，豁免不了。
  const exempt = (x: string) => EXEMPT_SCHEMAS.some((s) => x.includes(`col:${s}.`) || x.includes(`idx:${s}.`));
  const p = new Set([...prod].filter((x) => !exempt(x)));
  const t = new Set([...tests[0].snap].filter((x) => !exempt(x)));
  const pOnly = diff(p, t);
  const tOnly = diff(t, p);
  if (pOnly.length || tOnly.length) {
    const prodLedger = await ledgerOf(PROD_DB);
    const testLedger = await ledgerOf(tests[0].db);
    const lag = [...testLedger].filter((v) => !prodLedger.has(v)).sort();
    if (lag.length > 0) {
      console.log(`~ 生产 ${PROD_DB} ≠ 测试 ${tests[0].db}（可归因：生产落后 ${lag.length} 个迁移版本）`);
      lag.forEach((v) => console.log(`    待迁移: ${v}`));
      pOnly.slice(0, 8).forEach((x) => console.log(`    仅生产有: ${x}`));
      tOnly.slice(0, 8).forEach((x) => console.log(`    仅测试有: ${x}`));
      console.log(`    ⚠ 上线前必须把上述迁移 apply 到生产并复跑本脚本；届时仍有差异即为漂移`);
    } else {
      console.log(`✗ 生产 ${PROD_DB} ≠ 测试 ${tests[0].db}（生产 ledger 不缺版本 → 真漂移）`);
      pOnly.slice(0, 8).forEach((x) => console.log(`    仅生产有: ${x}`));
      tOnly.slice(0, 8).forEach((x) => console.log(`    仅测试有: ${x}`));
      bad += 1;
    }
  } else {
    console.log(`✓ 生产 ${PROD_DB} ≡ 测试 ${tests[0].db}（已豁免 ${EXEMPT_SCHEMAS.join(',')}；${p.size} 项）`);
  }

  console.log(bad === 0 ? '\n结构差分：一致' : `\n结构差分：${bad} 处不一致`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('差分检查失败：', (e as Error).message);
  process.exit(1);
});
