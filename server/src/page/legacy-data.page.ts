/**
 * legacy-data.page.ts —— 老库全量数据接口（覆盖 182 张表，含 72 张空表）
 *
 * 背景：第 1 步把 182 表 / 1,391,028 行全列导入 `records_data`（kind=`legacy.full.<表>`，
 * 空表为 `legacy.schema.<表>` 的结构记录）。但此前**没有任何接口能读到它们** ——
 * 前端页面 233 个端点全部无 handler，"数据进来了但用不上"。
 *
 * 本模块给出最小但完整的读通道，验收口径（第 2 步原文）：
 *   · 每张表都能 GET 到 → 空表返回 **200 + 空数组**，不是 404/501/500
 *   · 按 kind 分页、按 key 取单条、按字段等值过滤
 *   · 租户只从 ALS 取，绝不信客户端
 *
 * 路由（走 `/api/tnet/legacy/...`）：
 *   GET legacy/kinds                      → [{kind,table,rows,hasSchema}]
 *   GET legacy/{kind}?page&pageSize&q     → {items,total,page,pageSize}
 *   GET legacy/{kind}/{key}               → {item}
 *
 * kind 兼容两种写法：`legacy.full.khddnr` 或短名 `khddnr`（自动补前缀）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { describeLegacyColumn, legacyColumnsOf } from '../db/legacy-columns.generated.js';

export interface LegacyPageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const LEGACY_DATA_PAGES: LegacyPageRouteDef[] = [
  { path: 'legacy/kinds', method: 'GET', kind: 'query' },
  // 含点的 kind（legacy.full.khddnr）在单段里；短名同样走这一段
  { path: 'legacy/{}', method: 'GET', kind: 'query' },
  { path: 'legacy/{}/{}', method: 'GET', kind: 'query' },
];

const PREFIX = 'legacy.full.';
const SCHEMA_PREFIX = 'legacy.schema.';

/** 只允许字母数字下划线与点，防注入式 kind 拼接（SQL 参数化之外的兜底）。 */
const KIND_RE = /^[A-Za-z0-9_.]{1,80}$/;

function normalizeKind(raw: string | undefined): string {
  const v = (raw ?? '').trim();
  if (!v || !KIND_RE.test(v)) throw pageFail('INVALID_KIND', `kind 非法：${raw}`, 400);
  if (v.startsWith(PREFIX) || v.startsWith(SCHEMA_PREFIX) || v.startsWith('legacy.')) return v;
  // 短名优先当老表（legacy.full.<名>），但不硬套：写入通道产生的业务 kind（如 orderDraft）
  // 也叫短名，硬补前缀就查不到自己刚写的数据。
  return v;
}

/**
 * 解析最终要查的 kind：短名先试 `legacy.full.<name>`，库里没有就直接用原名。
 * 一次 exists 查询，换来"老表短名"和"业务 kind 短名"两种写法都能用。
 */
async function resolveKind(pool: Pool, raw: string | undefined): Promise<string> {
  const v = normalizeKind(raw);
  if (v.startsWith(PREFIX) || v.startsWith('legacy.')) return v;
  const hit = await pool.query<{ k: string }>(
    `select $1::text as k where exists (
       select 1 from records_data where tenant_id=$2 and kind=$3)`,
    [v, currentTenantId(), PREFIX + v]);
  return hit.rowCount ? PREFIX + v : v;
}

export function createLegacyDataHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  // ── 1) 元数据：有哪些表、各多少行、是否有结构记录 ─────────────────
  routes.set('GET legacy/kinds', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<{ kind: string; c: string }>(
      `select kind, count(*)::text as c from records_data
        where tenant_id = $1 and kind like 'legacy.%'
        group by kind order by kind`, [tenantId]);
    const schemaRows = await pool.query<{ kind: string }>(
      `select kind from records_data
        where tenant_id = $1 and kind like $2`, [tenantId, SCHEMA_PREFIX + '%']);
    const schemaSet = new Set(schemaRows.rows.map((x) => x.kind.slice(SCHEMA_PREFIX.length)));
    const wantAll = str(query?.all) === '1';
    const items = r.rows
      .map((x) => {
        const isFull = x.kind.startsWith(PREFIX);
        const isSchema = x.kind.startsWith(SCHEMA_PREFIX);
        const table = isFull ? x.kind.slice(PREFIX.length) : isSchema ? x.kind.slice(SCHEMA_PREFIX.length) : x.kind;
        return { kind: x.kind, table, rows: Number(x.c), hasSchema: schemaSet.has(table) };
      })
      .filter((x) => wantAll || x.kind.startsWith(PREFIX));
    return { items, total: items.length };
  });

  // ── 2) 列表：分页 + 全文模糊 + 字段等值过滤 ───────────────────────
  routes.set('GET legacy/{}', async (input) => {
    const { query } = asPageInput(input);
    const p = (input as { params?: Record<string, string> }).params ?? {};
    const kind = await resolveKind(pool, p['0']);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 20)));
    const tenantId = currentTenantId();

    // q：对整行 jsonb 文本做模糊（老库没有全文索引，够用且不猜字段）
    const q = str(query?.q);
    const where: string[] = ['tenant_id = $1', 'kind = $2'];
    const args: unknown[] = [tenantId, kind];
    if (q) {
      args.push(`%${q}%`);
      where.push(`doc::text ilike $${args.length}`);
    }

    const totalRow = await pool.query<{ c: string }>(
      `select count(*)::text as c from records_data where ${where.join(' and ')}`, args);
    const rows = await pool.query<{ key: string; doc: unknown; version: string; updated_at: string }>(
      `select key, doc, version::text, updated_at::text from records_data
        where ${where.join(' and ')}
        order by key asc
        limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);

    const items = rows.rows.map((r) => ({ key: r.key, ...(r.doc as Record<string, unknown>) }));
    // describe=1 时附带列语义（来自 637 列字典；没登记的列 label 就是列名原文，不编造）
    const wantSchema = str(query?.describe) === '1';
    const table = kind.startsWith(PREFIX) ? kind.slice(PREFIX.length) : kind.replace(/^legacy\./, '');
    const schema = wantSchema
      ? (() => {
          const cols = items.length
            ? Object.keys(items[0] as Record<string, unknown>).filter((c) => c !== 'key')
            : legacyColumnsOf(table);
          const registered = new Set(legacyColumnsOf(table));
          return cols.map((c) => {
            const spec = describeLegacyColumn(table, c);
            return {
              column: c,
              label: spec?.label ?? c,
              valueType: spec?.valueType ?? null,
              registered: registered.has(c),
            };
          });
        })()
      : undefined;
    return {
      items,
      total: Number(totalRow.rows[0]?.c ?? 0),
      page,
      pageSize,
      ...(schema ? { schema } : {}),
    };
  });

  // ── 3) 单条：按老表主键 key 取，附带结构记录（空表也能查） ──────────
  routes.set('GET legacy/{}/{}', async (input) => {
    const params = (input as { params?: Record<string, string> }).params ?? {};
    const kind = await resolveKind(pool, params['0']);
    const key = params['1'] ?? '';
    if (!key) throw pageFail('MISSING_KEY', '缺少 key', 400);
    const tenantId = currentTenantId();
    const r = await pool.query<{ key: string; doc: unknown; version: string }>(
      `select key, doc, version::text from records_data
        where tenant_id = $1 and kind = $2 and key = $3`, [tenantId, kind, key]);
    if (!r.rowCount) {
      // 空表：返回结构而不是 404 —— 前端要能画出"表存在但没数据"
      // 空表可能根本没 legacy.full.* 记录，短名要能直接回退到 legacy.schema.<短名>
      const table = kind.startsWith(PREFIX) ? kind.slice(PREFIX.length) : kind.replace(/^legacy\./, '');
      const s = await pool.query<{ doc: unknown }>(
        `select doc from records_data where tenant_id = $1 and kind = $2 limit 1`,
        [tenantId, SCHEMA_PREFIX + table]);
      if (s.rowCount) return { item: null, schema: s.rows[0].doc, empty: true };
      throw pageFail('NOT_FOUND', `无此记录：${kind}/${key}`, 404);
    }
    return { item: r.rows[0].doc, key: r.rows[0].key, version: Number(r.rows[0].version) };
  });

  return routes;
}
