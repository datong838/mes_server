/**
 * legacy-query.ts —— 老表直查原语（第 5 步补齐用）。
 *
 * 为什么需要它：`legacy-data.page.ts` 给的是"通用分页"，但真实页面的列表要的是
 * **按业务字段投影 + 按业务字段过滤**（例如按客户号过滤订单、按模具号查使用记录）。
 * 每个模块自己拼一遍 `doc->>'x' = $n` 会得到 20 套略有差异的 SQL，且过滤字段名写错
 * 时不会报错、只会静默返回空列表——这是最难查的一类 bug。
 *
 * 所以这里只做三件事，且都只**读**：
 *   ① kind 一律拼 `legacy.full.<表>`（老库导入基线，只读，禁止写入）
 *   ② 过滤只允许"已声明的字段白名单"（不在白名单 = 抛错，不静默空集）
 *   ③ 投影列由调用方显式给出（不给就全列，前端拿到的是老表原样 JSON）
 *
 * 写操作一律走新 kind + `createJsonStore`，不进这里（历史快照不可污染）。
 */
import type { Pool } from 'pg';
import { currentTenantId } from '../http/request-context.js';
import { pageFail } from './page-support.js';

export const LEGACY_PREFIX = 'legacy.full.';

export interface LegacyFilter {
  /** 老表列名（JSON key） */
  field: string;
  /** 期望值；undefined / 空串 视为不过滤 */
  value: string | undefined;
}

export interface LegacyQueryOptions {
  /** 老表名，如 `khddml` */
  table: string;
  /** 等值过滤（字段必须在 allowedFields 里） */
  filters?: LegacyFilter[];
  /** 允许被过滤的字段白名单；给出 filters 时必填，防字段名笔误静默空集 */
  allowedFields?: readonly string[];
  /** 关键字模糊：对给定字段做 ilike or 串联 */
  keyword?: { fields: readonly string[]; value?: string };
  /** 排序（默认 key asc，与导入顺序一致） */
  orderBy?: { field: string; dir?: 'asc' | 'desc' };
  /**
   * 自定义排序表达式（**必须是调用方写死的常量**，绝不拼用户输入）。
   * 用于字段是「不补零的文本时间」这类无法按字符串排的场景，例如 czrz.xdatetime
   * 的 `2026-11-26 9:57:11` 与 `16:06:51` 按字符串比会把 9 点排到 16 点前面。
   */
  orderBySql?: string;
  page: number;
  pageSize: number;
  /** 投影列；不给则返回全列 */
  columns?: readonly string[];
  /**
   * 排除值列表（用于"已停用主数据"这类不在主表标记的过滤）。
   * 必须带字段名与白名单校验；空数组视为不过滤。
   * 作用在 SQL 里（不是取回内存再筛），否则分页与 total 都会错。
   */
  exclude?: { field: string; values: readonly string[] };
  /**
   * 调用方**写死的常量 SQL 片段**（只有 `$n` 占位符 + values，绝不拼用户输入）。
   * 用于等值过滤表达不了的区间/组合条件，例如「合同 90 天内到期」。
   * 片段里的占位符从 $1 起编，本函数按 values 在参数列表中的实际位置重写。
   */
  rawWhere?: { sql: string; values: readonly unknown[] };
}

export interface LegacyPage<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** 只允许 [A-Za-z0-9_] 的表名，防拼接注入（值一律参数化，这里只防标识符）。 */
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function ident(name: string, what: string): string {
  if (!IDENT_RE.test(name)) throw pageFail('INVALID_FIELD', `${what} 非法：${name}`, 400);
  return name;
}

/**
 * 读老表一页。
 *
 * 排序默认 `key asc`：导入时 key 是按老表主键生成的，升序即"按单号/编号"，
 * 比 `updated_at` 更符合业务预期（导入批次时间戳彼此只差毫秒，排序抖动）。
 */
export async function readLegacyPage<T = Record<string, unknown>>(
  pool: Pool,
  o: LegacyQueryOptions,
): Promise<LegacyPage<T>> {
  const table = ident(o.table, 'table');
  const kind = LEGACY_PREFIX + table;
  const tenantId = currentTenantId();

  const where: string[] = ['tenant_id = $1', 'kind = $2'];
  const args: unknown[] = [tenantId, kind];

  for (const f of o.filters ?? []) {
    if (f.value === undefined || f.value === '') continue;
    const field = ident(f.field, 'filter.field');
    if (o.allowedFields && !o.allowedFields.includes(field)) {
      throw pageFail('FIELD_NOT_ALLOWED', `${table} 不支持按 ${field} 过滤（白名单外）`, 400);
    }
    args.push(f.value);
    where.push(`doc->>'${field}' = $${args.length}`);
  }

  if (o.exclude && o.exclude.values.length > 0) {
    const field = ident(o.exclude.field, 'exclude.field');
    if (o.allowedFields && !o.allowedFields.includes(field)) {
      throw pageFail('FIELD_NOT_ALLOWED', `${table} 不支持按 ${field} 排除（白名单外）`, 400);
    }
    args.push([...o.exclude.values]);
    where.push(`doc->>'${field}' <> all($${args.length}::text[])`);
  }

  const kw = o.keyword?.value;
  if (kw !== undefined && kw !== '' && o.keyword) {
    const parts: string[] = [];
    for (const f of o.keyword.fields) {
      const field = ident(f, 'keyword.field');
      args.push(`%${kw}%`);
      parts.push(`coalesce(doc->>'${field}','') ilike $${args.length}`);
    }
    if (parts.length) where.push(`(${parts.join(' or ')})`);
  }

  const whereSql = where.join(' and ');

  // rawWhere：片段内 $1…$n 改写成真实序号（接在已有参数之后）
  let finalWhereSql = whereSql;
  let finalArgs: unknown[] = args;
  if (o.rawWhere && o.rawWhere.values.length > 0) {
    const offset = args.length;
    finalArgs = [...args, ...o.rawWhere.values];
    finalWhereSql = `${whereSql} and (${o.rawWhere.sql.replace(/\$(\d+)/g, (_m, d) => `$${Number(d) + offset}`)})`;
  }
  const baseLen = finalArgs.length;

  const totalRow = await pool.query<{ c: string }>(
    `select count(*)::text as c from records_data where ${finalWhereSql}`, finalArgs,
  );

  let orderSql = 'key asc';
  if (o.orderBySql) {
    orderSql = o.orderBySql;
  } else if (o.orderBy) {
    const field = ident(o.orderBy.field, 'orderBy.field');
    const dir = o.orderBy.dir === 'desc' ? 'desc' : 'asc';
    orderSql = `doc->>'${field}' ${dir} nulls last, key asc`;
  }

  const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
    `select key, doc from records_data where ${finalWhereSql}
      order by ${orderSql}
      limit $${baseLen + 1} offset $${baseLen + 2}`,
    [...finalArgs, o.pageSize, Math.max(0, (o.page - 1) * o.pageSize)],
  );

  const items = rows.rows.map((r) => {
    const doc = r.doc ?? {};
    const withKey = { _key: r.key, ...doc } as Record<string, unknown>;
    if (!o.columns) return withKey as T;
    const picked: Record<string, unknown> = { _key: r.key };
    for (const c of o.columns) picked[c] = doc[c] ?? null;
    return picked as T;
  });

  return { items, total: Number(totalRow.rows[0]?.c ?? 0), page: o.page, pageSize: o.pageSize };
}

/**
 * 老表聚合：单列 sum / count，用于"旅程""看板"类只读页。
 * 只允许 sum 一个数值列，避免拼出任意 SQL。
 */
export async function sumLegacy(
  pool: Pool,
  table: string,
  field: string,
  filters: LegacyFilter[] = [],
  allowedFields?: readonly string[],
): Promise<number> {
  const t = ident(table, 'table');
  const f = ident(field, 'field');
  const where: string[] = ['tenant_id = $1', 'kind = $2'];
  const args: unknown[] = [currentTenantId(), LEGACY_PREFIX + t];
  for (const flt of filters) {
    if (flt.value === undefined || flt.value === '') continue;
    const ff = ident(flt.field, 'filter.field');
    if (allowedFields && !allowedFields.includes(ff)) {
      throw pageFail('FIELD_NOT_ALLOWED', `${t} 不支持按 ${ff} 过滤`, 400);
    }
    args.push(flt.value);
    where.push(`doc->>'${ff}' = $${args.length}`);
  }
  const r = await pool.query<{ s: string | null }>(
    `select coalesce(sum(nullif(doc->>'${f}','')::numeric),0)::text as s
       from records_data where ${where.join(' and ')}`, args,
  );
  return Number(r.rows[0]?.s ?? 0);
}

/**
 * 老表「多列去重计数」：一次查询算全部去重口径（工作台/旅程页统计用）。
 *
 * 为什么需要它：旅程/工作台页的量级数字（有几个项目、几个规格、几条路线…）原本是
 * 前端拿 `?pageSize=200` 的样本内存去重算出来的——数据一过 200 就静默低报，页面却
 * 写「全库」。这里把口径搬到 SQL 全量上，页面直接显示后端数字。
 *
 * spec.fields 写多个字段时按 coalesce(nullif(a,''), nullif(b,'')) 取第一个非空，
 * 用于「客户项目名缺失时退到客户产品代码」这类真实兜底；字段名仍走 ident 白名单校验。
 */
export interface DistinctSpec {
  /** 返回给前端的键名 */
  alias: string;
  /** 参与 coalesce 的字段（按优先级）；至少 1 个 */
  fields: readonly string[];
}

export async function distinctCountsLegacy(
  pool: Pool,
  table: string,
  specs: readonly DistinctSpec[],
  filters: LegacyFilter[] = [],
  allowedFields?: readonly string[],
): Promise<{ total: number; counts: Record<string, number> }> {
  const t = ident(table, 'table');
  const where: string[] = ['tenant_id = $1', 'kind = $2'];
  const args: unknown[] = [currentTenantId(), LEGACY_PREFIX + t];
  for (const flt of filters) {
    if (flt.value === undefined || flt.value === '') continue;
    const ff = ident(flt.field, 'filter.field');
    if (allowedFields && !allowedFields.includes(ff)) {
      throw pageFail('FIELD_NOT_ALLOWED', `${t} 不支持按 ${ff} 过滤`, 400);
    }
    args.push(flt.value);
    where.push(`doc->>'${ff}' = $${args.length}`);
  }
  if (specs.length === 0) throw pageFail('INVALID_FIELD', 'distinctCountsLegacy 至少需要一个字段', 400);
  const parts = specs.map((s) => {
    const cols = s.fields.map((f) => ident(f, 'distinct.field'));
    if (cols.length === 0) throw pageFail('INVALID_FIELD', 'distinct.fields 不能为空', 400);
    const expr = cols.length === 1
      ? `nullif(doc->>'${cols[0]}','')`
      : `coalesce(${cols.map((c) => `nullif(doc->>'${c}','')`).join(', ')})`;
    return `count(distinct ${expr})::text as "${ident(s.alias, 'distinct.alias')}"`;
  });
  const r = await pool.query<Record<string, string>>(
    `select count(*)::text as __total, ${parts.join(', ')}
       from records_data where ${where.join(' and ')}`, args,
  );
  const row = r.rows[0] ?? {};
  const counts: Record<string, number> = {};
  for (const s of specs) counts[s.alias] = Number(row[s.alias] ?? 0);
  return { total: Number(row.__total ?? 0), counts };
}

/** 老表按某列分组计数（看板/统计用）。 */
export async function groupLegacy(
  pool: Pool,
  table: string,
  groupField: string,
  filters: LegacyFilter[] = [],
  allowedFields?: readonly string[],
  limit = 50,
): Promise<Array<{ value: string; count: number }>> {
  const t = ident(table, 'table');
  const g = ident(groupField, 'groupField');
  const where: string[] = ['tenant_id = $1', 'kind = $2'];
  const args: unknown[] = [currentTenantId(), LEGACY_PREFIX + t];
  for (const flt of filters) {
    if (flt.value === undefined || flt.value === '') continue;
    const ff = ident(flt.field, 'filter.field');
    if (allowedFields && !allowedFields.includes(ff)) {
      throw pageFail('FIELD_NOT_ALLOWED', `${t} 不支持按 ${ff} 过滤`, 400);
    }
    args.push(flt.value);
    where.push(`doc->>'${ff}' = $${args.length}`);
  }
  const r = await pool.query<{ v: string | null; c: string }>(
    `select doc->>'${g}' as v, count(*)::text as c from records_data
      where ${where.join(' and ')} group by 1 order by 2 desc limit ${limit}`, args,
  );
  return r.rows.map((x) => ({ value: x.v ?? '', count: Number(x.c) }));
}
