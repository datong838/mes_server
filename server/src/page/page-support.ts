/**
 * page-support.ts —— page 聚合层公共支撑（M4-2）。
 *
 * 三个 page 模块共用，避免各写一套分页/过滤/错误：
 *  · 租户只从 ALS 取（`currentTenantId()`），绝不信客户端字段；
 *  · 列表读 `records_data`，过滤条件按 JSON 字段等值；
 *  · 错误统一 `{code,status,message}`，由 server 的 page 分支保留 status。
 */
import type { Pool } from 'pg';
import { createJsonStore } from '../db/json-store.js';
import { currentTenantId } from '../http/request-context.js';

export interface PageError extends Error {
  code: string;
  status: number;
}

export function pageFail(code: string, message: string, status = 400): PageError {
  const e = new Error(message) as PageError;
  e.code = code;
  e.status = status;
  e.name = 'PageError';
  return e;
}

export function storeOf(pool: Pool): ReturnType<typeof createJsonStore> {
  return createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });
}

/** page handler 的统一入参形状（server.ts 的 page 分支构造）。 */
export interface PageInput {
  query?: Record<string, string>;
  body?: unknown;
  headers?: Record<string, string | undefined>;
}

export function asPageInput(input: unknown): PageInput {
  if (input !== null && typeof input === 'object') return input as PageInput;
  return {};
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export interface ListOptions<T> {
  pool: Pool;
  kind: string;
  /** [JSON 字段名, 期望值]；值为 undefined 时忽略 */
  filters: Array<[string, string | undefined]>;
  page: number;
  pageSize: number;
  /** 返回结构是否带 page/pageSize（前端两种形状都存在） */
  withPaging: boolean;
  /** 模糊搜索字段（对 JSON 字段做 ilike） */
  keyword?: { field: string; value?: string };
  map?: (doc: T) => T;
}

/** 读 `records_data` 的一页 + 总数（租户隔离由 ALS 保证）。 */
export async function readList<T>(o: ListOptions<T>): Promise<
  { items: T[]; total: number } & { page?: number; pageSize?: number }
> {
  const tenantId = currentTenantId();
  const where: string[] = ['tenant_id = $1', 'kind = $2'];
  const args: unknown[] = [tenantId, o.kind];
  for (const [field, val] of o.filters) {
    if (val === undefined) continue;
    args.push(val);
    where.push(`doc->>'${field}' = $${args.length}`);
  }
  if (o.keyword?.value !== undefined) {
    args.push(`%${o.keyword.value}%`);
    where.push(`doc->>'${o.keyword.field}' ilike $${args.length}`);
  }
  const whereSql = where.join(' and ');

  const totalRow = await o.pool.query<{ c: string }>(
    `select count(*)::text as c from records_data where ${whereSql}`, args,
  );
  const rows = await o.pool.query<{ doc: T }>(
    `select doc from records_data where ${whereSql}
      order by updated_at desc, key asc
      limit $${args.length + 1} offset $${args.length + 2}`,
    [...args, o.pageSize, Math.max(0, (o.page - 1) * o.pageSize)],
  );
  const items = rows.rows.map((r) => (o.map ? o.map(r.doc) : r.doc));
  const base = { items, total: Number(totalRow.rows[0]?.c ?? 0) };
  return o.withPaging ? { ...base, page: o.page, pageSize: o.pageSize } : base;
}
