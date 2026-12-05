/**
 * db-boot.ts —— 迁移/播种共用的数据库引导工具。
 *
 * 两个职责：
 *   · 每库 ensure 一张 schema_migrations（幂等记账）
 *   · 按目录逐文件执行 SQL，事务化，成功后记账
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

export const DEFAULT_CONTROL_URL = process.env.CONTROL_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mrpmes';

export function controlUrl(): string {
  return DEFAULT_CONTROL_URL;
}

/** 用控制面连接串派生某个分片库的连接串。 */
export function shardUrl(host: string, port: number, dbName: string): string {
  const u = new URL(controlUrl());
  u.hostname = host;
  u.port = String(port);
  u.pathname = `/${dbName}`;
  return u.toString();
}

export async function connect(url: string): Promise<Client> {
  const c = new Client({ connectionString: url });
  await c.connect();
  return c;
}

export async function ensureLedger(c: Client): Promise<void> {
  await c.query(`
    create table if not exists public.schema_migrations (
      version    text primary key,
      applied_at timestamptz not null default now()
    )
  `);
}

async function isApplied(c: Client, version: string): Promise<boolean> {
  const r = await c.query('select 1 from public.schema_migrations where version = $1', [version]);
  return (r.rowCount ?? 0) > 0;
}

export function sqlFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  } catch {
    return [];
  }
}

/** 逐文件执行（幂等）。返回本次真正执行的数量。
 *
 * 2026-12-06 修正：大 DDL 文件不再整段单事务执行。
 * 原实现 `begin; query(整文件SQL); commit` 在 19,249 语句量级会触发
 * `out of shared memory`（max_locks_per_transaction=64 的锁上限，911 表
 * 每表 PK+约束+索引累积锁远超总量；psql -1 口径 2026-12-06 实测复现于 27158 行）。
 * 60 节当时的「幂等复跑 rc=0」是 psql 逐语句各自提交的口径，掩盖了这一点。
 *
 * 现行为：分批提交（默认每批 ≤2000 语句）。代价是批间失败不能整文件回滚，
 * 但幂等性由记账 + 文件内对象名可重放（CREATE TABLE 同名报错=批级中断，
 * 重跑前需人工核对半成品）保障。小文件（<2000 语句）行为与原版完全一致。
 */
export async function applyDir(c: Client, dir: string, tag: string): Promise<number> {
  let n = 0;
  for (const f of sqlFiles(dir)) {
    const version = `${tag}/${f}`;
    if (await isApplied(c, version)) continue;
    const sql = readFileSync(join(dir, f), 'utf8');
    const stmts = sql
      .split(/;\s*\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    // 小文件整事务（保持原原子性）；大文件分批
    const BATCH = 2000;
    if (stmts.length <= BATCH) {
      await c.query('begin');
      try {
        await c.query(sql);
        await c.query('insert into public.schema_migrations (version) values ($1)', [version]);
        await c.query('commit');
        console.log(`  ✓ ${version}（单事务 ${stmts.length} 语句）`);
        n += 1;
      } catch (e) {
        await c.query('rollback');
        throw new Error(`${version} 失败：${(e as Error).message}`);
      }
      continue;
    }
    // 大文件分批提交
    for (let i = 0; i < stmts.length; i += BATCH) {
      const batch = stmts.slice(i, i + BATCH).join(';\n') + ';\n';
      await c.query('begin');
      try {
        await c.query(batch);
        await c.query('commit');
      } catch (e) {
        await c.query('rollback');
        throw new Error(`${version} 批次 ${Math.floor(i / BATCH) + 1}（${i}-${i + BATCH} 语句）失败：${(e as Error).message}`);
      }
      process.stdout.write(`  … ${version} 批 ${Math.floor(i / BATCH) + 1}/${Math.ceil(stmts.length / BATCH)}\r`);
    }
    await c.query('insert into public.schema_migrations (version) values ($1)', [version]);
    console.log(`  ✓ ${version}（分批 ${Math.ceil(stmts.length / BATCH)} 批，${stmts.length} 语句）`);
    n += 1;
  }
  return n;
}

/** 库不存在则建（必须连到非目标库执行，且不能在事务里）。 */
export async function ensureDatabase(control: Client, dbName: string): Promise<boolean> {
  const r = await control.query('select 1 from pg_database where datname = $1', [dbName]);
  if ((r.rowCount ?? 0) > 0) return false;
  // 库名来自配置而非用户输入，仍做白名单校验防注入
  if (!/^[a-z][a-z0-9_]{2,62}$/.test(dbName)) throw new Error(`非法库名：${dbName}`);
  await control.query(`create database ${dbName}`);
  return true;
}
