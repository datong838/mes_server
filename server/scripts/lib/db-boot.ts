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

/** 逐文件执行（幂等）。返回本次真正执行的数量。 */
export async function applyDir(c: Client, dir: string, tag: string): Promise<number> {
  let n = 0;
  for (const f of sqlFiles(dir)) {
    const version = `${tag}/${f}`;
    if (await isApplied(c, version)) continue;
    const sql = readFileSync(join(dir, f), 'utf8');
    await c.query('begin');
    try {
      await c.query(sql);
      await c.query('insert into public.schema_migrations (version) values ($1)', [version]);
      await c.query('commit');
      console.log(`  ✓ ${version}`);
      n += 1;
    } catch (e) {
      await c.query('rollback');
      throw new Error(`${version} 失败：${(e as Error).message}`);
    }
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
