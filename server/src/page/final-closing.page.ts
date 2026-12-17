/**
 * final-closing.page.ts —— 第 4 步收尾：前端最后 13 条路径 + 订单详情 + 模具交接
 *
 * 覆盖（14 条路径 / 22 条路由）：
 *   delivery/risk-drafts                     GET/POST
 *   delivery/supplier-followup               GET
 *   delivery/supplier-followup/{}/followup   POST
 *   page/aluminiumExchange                   GET/POST
 *   page/aux-material                        GET/POST
 *   page/collaboration                       GET
 *   page/collaboration/tasks                 GET/POST
 *   page/configurationGovernance             GET/POST
 *   page/customerConfirm/list                GET
 *   page/customerConfirm/{}/confirm          POST
 *   shop-observations                        GET/POST
 *   shop-observations/{}                     PATCH
 *   tooling/handovers                        GET/POST
 *   orders/{}                                GET（订单详情）
 *
 * ## 实测数据（全部现查 mes_shard_01_test，不是推测）
 *   `khddnr` 19,959 行：`jhsj` 100% 有值（范围 1900-01-01 ~ 2027-12-31，**1 行 <2000 是脏值**）；
 *      `sjfhsl` 实发 / `dhsl` 订货都在行上 → 逾期未发**不用跨表**就能算。
 *      `khdm` **19,959 行全空** → 客户只能从订单头 `khddml.khdm` 取。
 *   `cljhcgdnr` 9,209 行：`cgqx` 100% 有值（**3 行 >2030 是脏值**）；
 *      `gydm`（供应商）**全空**，真实供应商代码在 `khdm`（187 家）——照字段名猜必错。
 *   `clrkdnr` **行上没有入库日期**（`accDate` 只有 24/9,808 行），必须 join `clrkdml.rksj`。
 *   `pubcllb` 65 行类别字典：03 包装 / 20 劳保 / 22 化工辅料 / 60 低值易耗 → 辅材 **2,018 个物料**。
 *   `pubclxx` 类别 40（铝废料）**0 条** → 废铝换棒没有历史物料，列表只能来自新建。
 *   `docFileDetails` 22 行**无客户字段** → `customerCode` 一律留空并标 `customerMissing`。
 *   `mjsyjl` 6,805 行：`mjbh` 模具号（模具交接的存在性校验用它）。
 *
 * ## 三条不猜
 *   ① 脏日期不参与逾期计算，但要**计数上报**（`dirtyDates`），不能静默丢掉。
 *   ② 客户物料没有主数据关联时留空 + 标 `missing`，绝不编一个名字。
 *   ③ 老库没有的表（换棒单 / 协作任务 / 治理规则 / 车间观察 / 交接单）全部走新 kind，
 *      并在返回里带 `_legacyRef` 或 `note` 说明来源。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import {
  createCollaborationTask,
  patchCollaborationTask,
  projectCollaborationTask,
} from '../collaboration/task-ontology.js';
import {
  PENDING_SEGMENTS,
  listPendingSourceItems,
  queryPendingSegmentCounts,
  segmentById,
  type PendingSegmentId,
} from '../collaboration/pending-sources.js';
import { generatePendingBatch } from '../collaboration/pending-batch.js';
import { queryDerivedView, describeDerivedViews } from '../collaboration/views.js';

export interface ClosingRouteDef {
  path: string;
  method: 'GET' | 'POST' | 'PATCH';
  kind: 'command' | 'query';
}

export const FINAL_CLOSING_PAGES: ClosingRouteDef[] = [
  { path: 'delivery/risk-drafts', method: 'GET', kind: 'query' },
  { path: 'delivery/risk-drafts', method: 'POST', kind: 'command' },
  { path: 'delivery/supplier-followup', method: 'GET', kind: 'query' },
  { path: 'delivery/supplier-followup/{}/followup', method: 'POST', kind: 'command' },
  { path: 'page/aluminiumExchange', method: 'GET', kind: 'query' },
  { path: 'page/aluminiumExchange', method: 'POST', kind: 'command' },
  { path: 'page/aux-material', method: 'GET', kind: 'query' },
  { path: 'page/aux-material', method: 'POST', kind: 'command' },
  { path: 'page/collaboration', method: 'GET', kind: 'query' },
  { path: 'page/collaboration/pending', method: 'GET', kind: 'query' },
  { path: 'page/collaboration/views', method: 'GET', kind: 'query' },
  { path: 'page/collaboration/pending-batch', method: 'POST', kind: 'command' },
  { path: 'page/collaboration/tasks', method: 'GET', kind: 'query' },
  { path: 'page/collaboration/tasks', method: 'POST', kind: 'command' },
  { path: 'page/collaboration/tasks/{}', method: 'PATCH', kind: 'command' },
  { path: 'page/configurationGovernance', method: 'GET', kind: 'query' },
  { path: 'page/configurationGovernance', method: 'POST', kind: 'command' },
  { path: 'page/customerConfirm/list', method: 'GET', kind: 'query' },
  { path: 'page/customerConfirm/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'shop-observations', method: 'GET', kind: 'query' },
  { path: 'shop-observations', method: 'POST', kind: 'command' },
  { path: 'shop-observations/{}', method: 'PATCH', kind: 'command' },
  { path: 'tooling/handovers', method: 'GET', kind: 'query' },
  { path: 'tooling/handovers', method: 'POST', kind: 'command' },
  { path: 'orders/{}', method: 'GET', kind: 'query' },
];

export const KIND_RISK_DRAFT = 'deliveryRiskDraft';
export const KIND_SUPPLIER_FOLLOWUP = 'supplierFollowup';
export const KIND_ALUMINIUM_EXCHANGE = 'aluminiumExchangeOrder';
export const KIND_AUX_MATERIAL = 'auxMaterialRecord';
export const KIND_COLLABORATION = 'collaborationTask';
export const KIND_GOVERNANCE_RULE = 'governanceRule';
export const KIND_CUSTOMER_CONFIRM = 'customerConfirm';
export const KIND_SHOP_OBSERVATION = 'shopObservation';
export const KIND_TOOLING_HANDOVER = 'toolingHandoverRecord';

/** 日期合法性：老库存在 1900-01-01 / 3010-11-28 这类脏值，必须显式剔除。 */
const DATE_MIN = '2000-01-01';
const DATE_MAX = '2030-12-31';

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${to.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/** 新 kind 的通用分页列表（过滤字段只来自代码常量，不接受用户传字段名）。 */
async function listKind<T>(
  pool: Pool,
  kind: string,
  opts: { filters?: Array<[string, string | undefined]>; page: number; pageSize: number },
): Promise<{ rows: Array<{ key: string; doc: T }>; total: number }> {
  const where = ['tenant_id=$1', 'kind=$2'];
  const args: unknown[] = [currentTenantId(), kind];
  for (const [f, v] of opts.filters ?? []) {
    if (v === undefined) continue;
    args.push(v);
    where.push(`doc->>'${f}' = $${args.length}`);
  }
  const sql = where.join(' and ');
  const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${sql}`, args);
  const rows = await pool.query<{ key: string; doc: T }>(
    `select key, doc from records_data where ${sql}
      order by updated_at desc limit $${args.length + 1} offset $${args.length + 2}`,
    [...args, opts.pageSize, (opts.page - 1) * opts.pageSize]);
  return { rows: rows.rows, total: Number(total.rows[0]?.c ?? 0) };
}

/** 客户名映射（pubkhxx 572 行）。 */
async function customerNames(pool: Pool): Promise<Map<string, string>> {
  const r = await pool.query<{ doc: { khdm?: string; khqc?: string; khmc?: string } }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`,
    [currentTenantId()]);
  return new Map(r.rows.map((x) => [String(x.doc.khdm ?? ''), String(x.doc.khqc ?? x.doc.khmc ?? '')]));
}

export function createFinalClosingHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ══════════════════════════════════════════════════════════════
  // 1) 发货风险草稿 —— 派生态来自订单行逾期未发（同表内可算，不跨表）
  // ══════════════════════════════════════════════════════════════
  routes.set('GET delivery/risk-drafts', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const asOf = str(query?.asOf) ?? today();
    const shipmentId = str(query?.shipmentId);
    const tenantId = currentTenantId();

    // 人工补录的风险草稿（新 kind）。先查出来：它插在派生段前面，决定派生段本页的偏移。
    const store = storeOf();
    const drafts = await listKind<Record<string, unknown>>(pool, KIND_RISK_DRAFT, {
      filters: [['shipmentId', shipmentId], ['status', str(query?.status)], ['riskLevel', str(query?.riskLevel)]],
      page: 1, pageSize: 2000,
    });
    const draftItems = drafts.rows.map((r) => ({
      id: r.key,
      shipmentId: String(r.doc.shipmentId ?? ''),
      title: String(r.doc.title ?? ''),
      riskLevel: String(r.doc.riskLevel ?? 'medium') as 'high' | 'medium' | 'low',
      status: String(r.doc.status ?? 'open'),
      description: String(r.doc.description ?? ''),
      owner: String(r.doc.owner ?? ''),
      dueDate: String(r.doc.dueDate ?? ''),
      createdAt: String(r.doc.createdAt ?? ''),
      updatedAt: String(r.doc.updatedAt ?? ''),
      source: 'draft' as const,
      delayDays: r.doc.dueDate ? daysBetween(String(r.doc.dueDate), asOf) : 0,
    }));
    // 派生段真分页：原实现 limit 3000 后在内存 slice，总数 6,319 时第 151 页之后全空。
    const legacyOffset = Math.max(0, (page - 1) * pageSize - draftItems.length);
    const legacyLimit = page === 1 ? Math.max(0, pageSize - draftItems.length) : pageSize;

    // 脏日期先计数（静默丢弃会让"逾期 0 条"看起来像好事）
    const dirty = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr'
          and (left(coalesce(doc->>'jhsj',''),10) < $2 or left(coalesce(doc->>'jhsj',''),10) > $3)`,
      [tenantId, DATE_MIN, DATE_MAX]);

    // 订单行逾期未发：按订单聚合。sjfhsl(实发) / dhsl(订货) 都在行上。
    const derive = await pool.query<{
      wfddbh: string; due: string; ordered: string; shipped: string; lines: string; products: string;
    }>(
      `select coalesce(doc->>'wfddbh','') wfddbh,
              max(left(coalesce(doc->>'jhsj',''),10)) due,
              coalesce(sum(coalesce(nullif(doc->>'dhsl','')::numeric,0)),0)::text ordered,
              coalesce(sum(coalesce(nullif(doc->>'sjfhsl','')::numeric,0)),0)::text shipped,
              count(*)::text lines,
              count(distinct coalesce(doc->>'cpdm',''))::text products
         from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr'
          and coalesce(doc->>'wfddbh','') <> ''
          and left(coalesce(doc->>'jhsj',''),10) between $2 and $3
          and left(coalesce(doc->>'jhsj',''),10) < $4
          ${shipmentId ? "and doc->>'wfddbh'=$5" : ''}
        group by 1
       having coalesce(sum(coalesce(nullif(doc->>'sjfhsl','')::numeric,0)),0)
            < coalesce(sum(coalesce(nullif(doc->>'dhsl','')::numeric,0)),0)
        order by 2 limit $5 offset $6`,
      shipmentId
        ? [tenantId, DATE_MIN, DATE_MAX, asOf, shipmentId, legacyLimit, legacyOffset]
        : [tenantId, DATE_MIN, DATE_MAX, asOf, legacyLimit, legacyOffset]);

    // 派生总数必须单独 count：上面 limit 3000 只限制了取回条数，
    // 直接把 rows.length 当 total 会在超过 3000 时低报（实测逾期订单 6,940 > 3,000）
    const deriveCount = await pool.query<{ c: string }>(
      `select count(*)::text c from (
         select 1 from records_data
          where tenant_id=$1 and kind='legacy.full.khddnr'
            and coalesce(doc->>'wfddbh','') <> ''
            and left(coalesce(doc->>'jhsj',''),10) between $2 and $3
            and left(coalesce(doc->>'jhsj',''),10) < $4
            ${shipmentId ? "and doc->>'wfddbh'=$5" : ''}
          group by coalesce(doc->>'wfddbh','')
         having coalesce(sum(coalesce(nullif(doc->>'sjfhsl','')::numeric,0)),0)
              < coalesce(sum(coalesce(nullif(doc->>'dhsl','')::numeric,0)),0)
       ) t`,
      shipmentId ? [tenantId, DATE_MIN, DATE_MAX, asOf, shipmentId] : [tenantId, DATE_MIN, DATE_MAX, asOf]);
    const derivedTotal = Number(deriveCount.rows[0]?.c ?? 0);

    // 等级分布同样按全量算：用被截断的 3000 条会让 high 恒为 3000（实测踩到）
    const levelR = await pool.query<{ high: string; medium: string; low: string }>(
      `select count(*) filter (where delay >= 30)::text high,
              count(*) filter (where delay >= 7 and delay < 30)::text medium,
              count(*) filter (where delay < 7)::text low
         from (
           -- $4 必须显式 ::text 再转 date，否则 PG 会把参数推断成 date，
           -- 下面 where 里 left(...) < $4 就变成 text < date 报 42883（实测踩到）
           select (($4::text)::date - max(left(coalesce(doc->>'jhsj',''),10))::date) delay
             from records_data
            where tenant_id=$1 and kind='legacy.full.khddnr'
              and coalesce(doc->>'wfddbh','') <> ''
              and left(coalesce(doc->>'jhsj',''),10) between $2 and $3
              and left(coalesce(doc->>'jhsj',''),10) < $4
              ${shipmentId ? "and doc->>'wfddbh'=$5" : ''}
            group by coalesce(doc->>'wfddbh','')
           having coalesce(sum(coalesce(nullif(doc->>'sjfhsl','')::numeric,0)),0)
                < coalesce(sum(coalesce(nullif(doc->>'dhsl','')::numeric,0)),0)
         ) t`,
      shipmentId ? [tenantId, DATE_MIN, DATE_MAX, asOf, shipmentId] : [tenantId, DATE_MIN, DATE_MAX, asOf]);

    const derived = derive.rows.map((x) => {
      const ordered = round2(Number(x.ordered));
      const shipped = round2(Number(x.shipped));
      const delayDays = daysBetween(x.due, asOf);
      const riskLevel: 'high' | 'medium' | 'low' = delayDays >= 30 ? 'high' : delayDays >= 7 ? 'medium' : 'low';
      return {
        id: `RISK-${x.wfddbh}`,
        shipmentId: x.wfddbh,
        title: `订单 ${x.wfddbh} 逾期 ${delayDays} 天未发完`,
        riskLevel,
        status: 'open',
        description: `订货 ${ordered} / 已发 ${shipped} / 未发 ${round2(ordered - shipped)}（${x.lines} 行，${x.products} 个产品）`,
        owner: '',
        dueDate: x.due,
        createdAt: '',
        updatedAt: '',
        orderedQty: ordered,
        shippedQty: shipped,
        remainQty: round2(ordered - shipped),
        lineCount: Number(x.lines),
        productCount: Number(x.products),
        source: 'derived' as const,
        delayDays,
      };
    });

    // 草稿只出现在第 1 页最前面；派生段已按 due 升序（=delay 降序）由 SQL 分页返回
    const items = page === 1 ? [...draftItems, ...derived].slice(0, pageSize) : derived;
    return {
      items,
      total: derivedTotal + draftItems.length,
      page, pageSize,
      asOf,
      // 已改真分页，不再有 3000 条截断；保留字段是为了老调用方不炸
      derivedCapped: false,
      byLevel: {
        high: Number(levelR.rows[0]?.high ?? 0) + draftItems.filter((x) => x.riskLevel === 'high').length,
        medium: Number(levelR.rows[0]?.medium ?? 0) + draftItems.filter((x) => x.riskLevel === 'medium').length,
        low: Number(levelR.rows[0]?.low ?? 0) + draftItems.filter((x) => x.riskLevel === 'low').length,
      },
      dirtyDates: Number(dirty.rows[0]?.c ?? 0),
      note: '派生态 = 订单行 jhsj < asOf 且 sjfhsl < dhsl（同表可算）；脏日期（<2000 或 >2030）已剔除并计入 dirtyDates',
    };
  });

  routes.set('POST delivery/risk-drafts', async (input) => {
    const b = bodyOf(input);
    const shipmentId = need(str(b.shipmentId), 'shipmentId');
    const title = need(str(b.title), 'title');
    const riskLevel = str(b.riskLevel) ?? 'medium';
    if (!['high', 'medium', 'low'].includes(riskLevel)) {
      throw pageFail('INVALID_LEVEL', `riskLevel 只能是 high/medium/low，收到 ${riskLevel}`, 400);
    }
    // 发货单号必须真实：执行发货单 xsfhdml 或订单头 khddml 之一
    const hit = await pool.query<{ c: string }>(
      `select (
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml' and doc->>'xsfhdh'=$2)
       + (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.khddml' and doc->>'wfddbh'=$2)
       )::text c`, [currentTenantId(), shipmentId]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('SHIPMENT_NOT_FOUND', `发货单/订单 ${shipmentId} 不存在`, 404);
    }
    const store = storeOf();
    const key = `${shipmentId}#${title}`.slice(0, 120);
    const cur = await store.get<Record<string, unknown>>(KIND_RISK_DRAFT, key);
    if (cur) {
      return { id: key, status: String(cur.doc.status ?? 'open'), replayed: true };
    }
    const now = new Date().toISOString();
    await store.insert(KIND_RISK_DRAFT, key, {
      shipmentId, title, riskLevel,
      status: 'open',
      description: str(b.description) ?? '',
      owner: str(b.owner) ?? '',
      dueDate: str(b.dueDate) ?? '',
      createdAt: now, updatedAt: now, version: '1',
      _legacyRef: { kind: 'legacy.full.xsfhdml', key: shipmentId },
    });
    return { id: key, status: 'open', riskLevel, replayed: false };
  });

  // ══════════════════════════════════════════════════════════════
  // 2) 供应商交付跟进 —— 采购行 cgqx(到期) vs shsl(已收)
  //    注意：cljhcgdnr.gydm 全空，供应商代码在 khdm（187 家）
  // ══════════════════════════════════════════════════════════════
  routes.set('GET delivery/supplier-followup', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const asOf = str(query?.asOf) ?? today();
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const wantStatus = str(query?.status);

    const dirty = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and (left(coalesce(doc->>'cgqx',''),10) < $2 or left(coalesce(doc->>'cgqx',''),10) > $3)`,
      [tenantId, DATE_MIN, DATE_MAX]);

    // asOf 只在 JS 里算 delayDays，不进 SQL —— 传进 args 会让占位符错位（实测 08P01）
    const supplierFilter = str(query?.supplierCode)?.trim() ?? '';
    const args: unknown[] = [tenantId, DATE_MIN, DATE_MAX];
    let kwSql = '';
    if (kw) {
      args.push(`%${kw}%`);
      kwSql = ` and (coalesce(r.doc->>'cgdh','') ilike $${args.length}
                     or coalesce(r.doc->>'cldm','') ilike $${args.length}
                     or coalesce(r.doc->>'khdm','') ilike $${args.length}
                     or coalesce(p.doc->>'clmc','') ilike $${args.length})`;
    }
    if (supplierFilter) {
      args.push(supplierFilter);
      kwSql += ` and coalesce(r.doc->>'khdm','') = $${args.length}`;
    }
    // 材料名从 pubclxx.clmc 补（cljhcgdnr 只有规格 wlgg，没有名称；8,282/9,209 能命中）
    const rows = await pool.query<{
      cgdh: string; cx: string; khdm: string; cldm: string; wlgg: string;
      cgsl: string; shsl: string; cgqx: string; jldw: string; cgxj: string; clmc: string;
    }>(
      `select coalesce(r.doc->>'cgdh','') cgdh,
              coalesce(r.doc->>'cx','') cx,
              coalesce(r.doc->>'khdm','') khdm,
              coalesce(r.doc->>'cldm','') cldm,
              coalesce(r.doc->>'wlgg','') wlgg,
              coalesce(r.doc->>'cgsl','') cgsl,
              coalesce(r.doc->>'shsl','') shsl,
              coalesce(r.doc->>'cgqx','') cgqx,
              coalesce(r.doc->>'jldw','') jldw,
              coalesce(r.doc->>'cgxj','') cgxj,
              coalesce(p.doc->>'clmc','') clmc
         from records_data r
         left join records_data p on p.tenant_id=$1 and p.kind='legacy.full.pubclxx'
              and coalesce(p.doc->>'cldm','') = coalesce(r.doc->>'cldm','')
        where r.tenant_id=$1 and r.kind='legacy.full.cljhcgdnr'
          and left(coalesce(r.doc->>'cgqx',''),10) between $2 and $3
          and coalesce(nullif(r.doc->>'shsl','')::numeric,0) < coalesce(nullif(r.doc->>'cgsl','')::numeric,0)
          ${kwSql}
        order by 8 limit 5000`, args);

    const names = await customerNames(pool);
    const st = storeOf();
    const followUps = await listKind<Record<string, unknown>>(pool, KIND_SUPPLIER_FOLLOWUP, { page: 1, pageSize: 5000 });
    const fMap = new Map(followUps.rows.map((r) => [r.key, r.doc]));

    const items = rows.rows.map((x) => {
      const key = `${x.cgdh}#${x.cx}`;
      const f = fMap.get(key);
      const due = x.cgqx.slice(0, 10);
      const delayDays = daysBetween(due, asOf);
      const status = f?.promisedDate
        ? 'promised'
        : delayDays > 0 ? 'overdue' : 'pending';
      return {
        id: key,
        supplierCode: x.khdm,
        supplierName: names.get(x.khdm) ?? '',
        nameMissing: !names.has(x.khdm),
        poNo: x.cgdh,
        materialCode: x.cldm,
        materialName: x.clmc || '',
        spec: x.wlgg,
        qty: round2(n(x.cgsl)),
        receivedQty: round2(n(x.shsl)),
        openQty: round2(n(x.cgsl) - n(x.shsl)),
        unit: x.jldw,
        unitPrice: round2(n(x.cgxj)),
        requiredDate: due,
        promisedDate: f?.promisedDate ? String(f.promisedDate) : null,
        lastFollowupAt: f?.lastFollowupAt ? String(f.lastFollowupAt) : null,
        lastNote: f?.note ? String(f.note) : null,
        delayDays,
        status,
        source: 'legacy.full.cljhcgdnr',
      };
    }).filter((x) => (wantStatus ? x.status === wantStatus : true));

    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length,
      page, pageSize, asOf,
      stats: {
        overdue: items.filter((x) => x.status === 'overdue').length,
        promised: items.filter((x) => x.status === 'promised').length,
        pending: items.filter((x) => x.status === 'pending').length,
        suppliers: new Set(items.map((x) => x.supplierCode)).size,
        totalLines: items.length,
        totalOpenQty: round2(items.reduce((s2, x) => s2 + (x.openQty > 0 ? x.openQty : 0), 0)),
        /** 逾期分档：0-7 / 8-30 / 31-90 / 90+（天数越大越急） */
        buckets: {
          d7: items.filter((x) => x.delayDays > 0 && x.delayDays <= 7).length,
          d30: items.filter((x) => x.delayDays > 7 && x.delayDays <= 30).length,
          d90: items.filter((x) => x.delayDays > 30 && x.delayDays <= 90).length,
          over90: items.filter((x) => x.delayDays > 90).length,
        },
        maxDelayDays: items.reduce((m, x) => Math.max(m, x.delayDays), 0),
      },
      /** 供应商下拉：按未收满行数倒序，前端不用再算 */
      supplierOptions: [...items.reduce((m, x) => {
        const cur = m.get(x.supplierCode) ?? { code: x.supplierCode, name: x.supplierName, lines: 0 };
        cur.lines += 1;
        m.set(x.supplierCode, cur);
        return m;
      }, new Map<string, { code: string; name: string; lines: number }>()).values()]
        .sort((a, b) => b.lines - a.lines)
        .slice(0, 200),
      dirtyDates: Number(dirty.rows[0]?.c ?? 0),
      filters: { status: wantStatus ?? null, supplierCode: supplierFilter || null, keyword: kw ?? null },
      note: '只列未收满行（shsl<cgsl）；供应商代码取 khdm（gydm 实测全空，khdm 实测 100% 是 khlb=02/03 的往来单位）；'
        + '采购期限里的异常日期已剔除；材料名按物料档案补齐（补 8,282/9,209）。',
    };
  });

  routes.set('POST delivery/supplier-followup/{}/followup', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const b = bodyOf(input);
    const note = need(str(b.note), 'note');
    const [cgdh, cx] = id.split('#');
    if (!cgdh || cx === undefined) throw pageFail('INVALID_ID', `id 形如 采购单号#行号，收到 ${id}`, 400);
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.cljhcgdnr' and doc->>'cgdh'=$2 and doc->>'cx'=$3`,
      [currentTenantId(), cgdh, cx]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('PURCHASE_LINE_NOT_FOUND', `采购行 ${id} 不存在`, 404);
    }
    const promised = str(b.promisedDate);
    if (promised && !/^\d{4}-\d{2}-\d{2}/.test(promised)) {
      throw pageFail('INVALID_PROMISED_DATE', `promisedDate 需 YYYY-MM-DD，收到 ${promised}`, 400);
    }
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_SUPPLIER_FOLLOWUP, id);
    const now = new Date().toISOString();
    const doc = {
      ...(cur?.doc ?? {}),
      poNo: cgdh, lineNo: cx,
      note,
      promisedDate: promised ?? (cur?.doc.promisedDate ?? null),
      lastFollowupAt: now,
      history: [
        ...(((cur?.doc.history as Array<Record<string, unknown>> | undefined) ?? [])),
        { at: now, note, promisedDate: promised ?? null, by: currentTenantId() },
      ].slice(-50),
      status: promised ? 'promised' : 'overdue',
      version: String(Number(cur?.doc.version ?? 0) + 1),
      _legacyRef: { kind: 'legacy.full.cljhcgdnr', key: id },
    };
    await store.put(KIND_SUPPLIER_FOLLOWUP, id, doc);
    return { id, status: doc.status, promisedDate: doc.promisedDate, lastFollowupAt: now, followupCount: doc.history.length };
  });

  // ══════════════════════════════════════════════════════════════
  // 3) 废铝换棒 —— pubclxx 类别 40（铝废料）实测 0 条 → 只能新建
  // ══════════════════════════════════════════════════════════════
  routes.set('GET page/aluminiumExchange', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();

    const orders = await listKind<Record<string, unknown>>(pool, KIND_ALUMINIUM_EXCHANGE, { page, pageSize });
    // 参照值：铝棒（类别 01001）出库累计，证明换棒的下游是真实在用的
    const rod = await pool.query<{ kg: string }>(
      `select coalesce(sum(coalesce(nullif(r.doc->>'sl','')::numeric,0)),0)::text kg
         from records_data r
        where r.tenant_id=$1 and r.kind='legacy.full.clckdnr'
          and r.doc->>'cldm' in (
            select doc->>'cldm' from records_data
             where tenant_id=$1 and kind='legacy.full.pubclxx'
               and left(coalesce(doc->>'cllb',''),5)='01001')`, [tenantId]);
    const scrap = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.pubclxx' and left(coalesce(doc->>'cllb',''),2)='40'`,
      [tenantId]);

    return {
      items: orders.rows.map((r) => ({
        id: r.key,
        orderNo: String(r.doc.orderNo ?? r.key),
        customerId: String(r.doc.customerId ?? ''),
        scrapWeightKg: round2(n(r.doc.scrapWeightKg)),
        rodWeightKg: round2(n(r.doc.rodWeightKg)),
        exchangeRate: n(r.doc.exchangeRate),
        status: String(r.doc.status ?? 'submitted'),
        createdAt: String(r.doc.createdAt ?? ''),
      })),
      total: orders.total, page, pageSize,
      reference: {
        rodOutboundKg: round2(Number(rod.rows[0]?.kg ?? 0)),
        scrapMaterialCount: Number(scrap.rows[0]?.c ?? 0),
      },
      note: '现有数据没有铝废料物料（pubclxx 类别 40 实测 0 条），换棒单从新建起算；rodOutboundKg 是铝棒出库累计，可作业务量参照',
    };
  });

  routes.set('POST page/aluminiumExchange', async (input) => {
    const b = bodyOf(input);
    const customerId = need(str(b.customerId), 'customerId');
    const raw = Array.isArray(b.items) ? (b.items as Record<string, unknown>[]) : [];
    if (raw.length === 0) throw pageFail('EMPTY_ITEMS', '换棒单至少一行', 400);

    const cust = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.pubkhxx' and doc->>'khdm'=$2`,
      [currentTenantId(), customerId]);
    if (Number(cust.rows[0]?.c ?? 0) === 0) {
      throw pageFail('CUSTOMER_NOT_FOUND', `客户 ${customerId} 不存在`, 404);
    }

    let scrapWeightKg = 0;
    let rodWeightKg = 0;
    const lines: Array<Record<string, unknown>> = [];
    for (const [i, it] of raw.entries()) {
      const scrapType = need(str(it.scrapType), `items[${i}].scrapType`);
      const weight = n(it.scrapWeightKg);
      const rate = n(it.exchangeRate);
      if (weight <= 0) throw pageFail('INVALID_WEIGHT', `items[${i}].scrapWeightKg 必须 > 0`, 400);
      // 换棒率是"出棒/投废"比例，物理上不可能超过 1.5（超过说明单位或口径错）
      if (rate <= 0 || rate > 1.5) {
        throw pageFail('INVALID_RATE', `items[${i}].exchangeRate 应在 (0, 1.5]，收到 ${rate}`, 400);
      }
      const rod = round2(weight * rate);
      scrapWeightKg = round2(scrapWeightKg + weight);
      rodWeightKg = round2(rodWeightKg + rod);
      lines.push({ scrapType, scrapWeightKg: round2(weight), exchangeRate: rate, rodWeightKg: rod });
    }

    const idem = str(b.idempotencyKey);
    const store = storeOf();
    const orderNo = `AL-${today().replace(/-/g, '')}-${String(Date.now()).slice(-6)}`;
    const key = idem ? `idem:${idem}` : orderNo;
    const cur = await store.get<Record<string, unknown>>(KIND_ALUMINIUM_EXCHANGE, key);
    if (cur) {
      return { orderNo: String(cur.doc.orderNo ?? ''), rodWeightKg: n(cur.doc.rodWeightKg), status: String(cur.doc.status ?? ''), replayed: true };
    }
    const now = new Date().toISOString();
    await store.insert(KIND_ALUMINIUM_EXCHANGE, key, {
      orderNo, customerId, lines, scrapWeightKg, rodWeightKg,
      status: 'submitted', createdAt: now, createdBy: currentTenantId(), version: '1',
    });
    return { orderNo, scrapWeightKg, rodWeightKg, status: 'submitted', lines: lines.length, replayed: false };
  });

  // ══════════════════════════════════════════════════════════════
  // 4) 辅材台账 —— pubclxx 类别 03/20/22/60 共 2,018 个物料
  //    入库日期必须 join clrkdml.rksj（行上 accDate 只有 24/9,808）
  // ══════════════════════════════════════════════════════════════
  const AUX_CATS: Record<string, string[]> = {
    packaging: ['03'],
    labor: ['20'],
    chemical: ['22'],
    lowValue: ['60'],
    all: ['03', '20', '22', '60'],
  };

  routes.set('GET page/aux-material', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kindParam = str(query?.kind) ?? 'all';
    const prefixes = AUX_CATS[kindParam];
    if (!prefixes) {
      throw pageFail('INVALID_KIND', `kind 只能是 ${Object.keys(AUX_CATS).join('/')}，收到 ${kindParam}`, 400);
    }
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const args: unknown[] = [tenantId, prefixes];
    let kwSql = '';
    if (kw) {
      args.push(`%${kw}%`);
      kwSql = ` and (c.doc->>'cldm' ilike $${args.length} or c.doc->>'clmc' ilike $${args.length})`;
    }

    // 派生态：辅材的入库行（带 clrkdml.rksj 作为发生时间）
    const totalR = await pool.query<{ c: string }>(
      `select count(*)::text c
         from records_data r
         join records_data c on c.tenant_id=r.tenant_id and c.kind='legacy.full.pubclxx' and c.doc->>'cldm'=r.doc->>'cldm'
        where r.tenant_id=$1 and r.kind='legacy.full.clrkdnr'
          and left(coalesce(c.doc->>'cllb',''),2) = any($2::text[]) ${kwSql}`, args);

    const rows = await pool.query<{
      key: string; cldm: string; clmc: string; cllb: string; dw: string;
      sl: string; je: string; rkdh: string; rksj: string;
    }>(
      `select r.key,
              coalesce(r.doc->>'cldm','') cldm,
              coalesce(c.doc->>'clmc','') clmc,
              coalesce(c.doc->>'cllb','') cllb,
              coalesce(c.doc->>'jldw','') dw,
              coalesce(r.doc->>'sl','') sl,
              coalesce(r.doc->>'je','') je,
              coalesce(r.doc->>'rkdh','') rkdh,
              coalesce(h.doc->>'rksj','') rksj
         from records_data r
         join records_data c on c.tenant_id=r.tenant_id and c.kind='legacy.full.pubclxx' and c.doc->>'cldm'=r.doc->>'cldm'
         left join records_data h on h.tenant_id=r.tenant_id and h.kind='legacy.full.clrkdml' and h.doc->>'rkdh'=r.doc->>'rkdh'
        where r.tenant_id=$1 and r.kind='legacy.full.clrkdnr'
          and left(coalesce(c.doc->>'cllb',''),2) = any($2::text[]) ${kwSql}
        order by 9 desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);

    // 自建记录（补录/领用）
    const mine = await listKind<Record<string, unknown>>(pool, KIND_AUX_MATERIAL, { page: 1, pageSize: 500 });
    const selfItems = mine.rows.map((r) => ({
      id: r.key,
      kind: String(r.doc.kind ?? ''),
      materialCode: String(r.doc.materialCode ?? ''),
      materialName: String(r.doc.materialName ?? ''),
      quantity: round2(n(r.doc.quantity)),
      unit: String(r.doc.unit ?? ''),
      operator: String(r.doc.operator ?? ''),
      occurredAt: String(r.doc.occurredAt ?? ''),
      remark: String(r.doc.remark ?? ''),
      amount: null,
      source: 'record' as const,
    }));

    const legacyItems = rows.rows.map((x) => ({
      id: `IN-${x.key}`,
      kind: x.cllb,
      materialCode: x.cldm,
      materialName: x.clmc,
      quantity: round2(n(x.sl)),
      unit: x.dw,
      operator: '',
      occurredAt: x.rksj,
      remark: `入库单 ${x.rkdh}`,
      amount: round2(n(x.je)),
      source: 'legacy' as const,
    }));

    const merged = [...selfItems, ...legacyItems];
    const start = (page - 1) * pageSize;
    return {
      items: merged.slice(start, start + pageSize),
      total: Number(totalR.rows[0]?.c ?? 0) + selfItems.length,
      page, pageSize,
      categories: prefixes,
      // 辅材物料基数（pubclxx 类别口径），前端可展示"覆盖 2,018 个物料中的多少"
      materialCount: await pool.query<{ c: string }>(
        `select count(*)::text c from records_data
          where tenant_id=$1 and kind='legacy.full.pubclxx'
            and left(coalesce(doc->>'cllb',''),2) = any($2::text[])`, [tenantId, prefixes])
        .then((r) => Number(r.rows[0]?.c ?? 0)),
      note: '派生态来自辅材入库行（发生时间取入库单上的时间，明细行本身没有日期）；本系统自建的记录排在前',
    };
  });

  routes.set('POST page/aux-material', async (input) => {
    const b = bodyOf(input);
    const materialCode = need(str(b.materialCode), 'materialCode');
    const quantity = n(b.quantity);
    if (quantity <= 0) throw pageFail('INVALID_QUANTITY', 'quantity 必须 > 0', 400);
    const hit = await pool.query<{ clmc: string; dw: string; cllb: string }>(
      `select coalesce(doc->>'clmc','') clmc, coalesce(doc->>'jldw','') dw, coalesce(doc->>'cllb','') cllb
         from records_data
        where tenant_id=$1 and kind='legacy.full.pubclxx' and doc->>'cldm'=$2 limit 1`,
      [currentTenantId(), materialCode]);
    if (hit.rowCount === 0) {
      throw pageFail('MATERIAL_NOT_FOUND', `物料 ${materialCode} 不存在（pubclxx）`, 404);
    }
    const mat = hit.rows[0]!;
    // kind 允许三种写法：GET 的别名（packaging/labor/...）、两位类别码（03/20/...）、物料真实类别（0301）
    const rawKind = str(b.kind);
    let kindParam = mat.cllb.slice(0, 2);
    if (rawKind) {
      if (AUX_CATS[rawKind]) {
        kindParam = AUX_CATS[rawKind]![0]!;
      } else if (/^\d{2}$/.test(rawKind) && AUX_CATS.all.includes(rawKind)) {
        kindParam = rawKind;
      } else if (rawKind === mat.cllb) {
        kindParam = mat.cllb.slice(0, 2);
      } else {
        throw pageFail('INVALID_KIND',
          `kind 需为 ${Object.keys(AUX_CATS).filter((k) => k !== 'all').join('/')}、03/20/22/60 或该物料真实类别 ${mat.cllb}，收到 ${rawKind}`, 400);
      }
      // 别名与物料真实类别必须对得上（把劳保当包装入库属于错账）
      if (!mat.cllb.startsWith(kindParam)) {
        throw pageFail('CATEGORY_MISMATCH',
          `物料 ${materialCode} 真实类别 ${mat.cllb}，与传入 kind=${rawKind}(${kindParam}) 不符`, 409);
      }
    }
    const store = storeOf();
    const idem = str(b.requestId) ?? str(b.idempotencyKey);
    const key = idem ? `idem:${idem}` : `${materialCode}:${Date.now()}`;
    if (idem && await store.has(KIND_AUX_MATERIAL, key)) {
      const cur = await store.get<Record<string, unknown>>(KIND_AUX_MATERIAL, key);
      return { id: key, replayed: true, quantity: n(cur?.doc.quantity) };
    }
    const now = new Date().toISOString();
    await store.insert(KIND_AUX_MATERIAL, key, {
      kind: kindParam,
      materialCode,
      materialName: str(b.materialName) ?? mat.clmc,
      quantity: round2(quantity),
      unit: str(b.unit) ?? mat.dw,
      operator: str(b.operator) ?? '',
      occurredAt: str(b.occurredAt) ?? now,
      remark: str(b.remark) ?? '',
      createdAt: now, createdBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.pubclxx', key: materialCode },
    });
    return { id: key, kind: kindParam, materialCode, quantity: round2(quantity), replayed: false };
  });

  // ══════════════════════════════════════════════════════════════
  // 5) 协作任务 —— 老库无表，纯新建；但"待办基数"用真实未完成单据
  // ══════════════════════════════════════════════════════════════
  routes.set('GET page/collaboration', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    // B02：悬单批次生成后任务数可达万级，按 SQL 聚合统计（原 listKind pageSize 5000 会截断）
    const statusRows = await pool.query<{ s: string; c: string }>(
      `select coalesce(doc->>'status','pending') s, count(*)::text c
         from records_data
        where tenant_id=$1 and kind=$2
        group by 1`, [tenantId, KIND_COLLABORATION]);
    const byStatus: Record<string, number> = { pending: 0, in_progress: 0, blocked: 0, done: 0 };
    let taskTotal = 0;
    for (const row of statusRows.rows) {
      const c = Number(row.c);
      byStatus[row.s] = (byStatus[row.s] ?? 0) + c;
      taskTotal += c;
    }
    // 真实待办基数（证明"协作"背后有真实工作量）
    const backlog = await pool.query<{ mold: string; purchase: string; knowledge: string }>(
      `select
         (select count(distinct doc->>'mjbh') from records_data where tenant_id=$1 and kind='legacy.full.mjsyjl')::text mold,
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
            and coalesce(nullif(doc->>'shsl','')::numeric,0) < coalesce(nullif(doc->>'cgsl','')::numeric,0))::text purchase,
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.docFileDetails'
            and doc->>'fileState'='待审')::text knowledge`, [tenantId]);
    return {
      total: taskTotal,
      byStatus,
      backlog: {
        moldsInUse: Number(backlog.rows[0]?.mold ?? 0),
        openPurchaseLines: Number(backlog.rows[0]?.purchase ?? 0),
        pendingDocs: Number(backlog.rows[0]?.knowledge ?? 0),
      },
      asOf: str(query?.asOf) ?? today(),
      note: '现有数据没有协作任务表；backlog 来自真实未完成单据，供"该协作多少事"参照',
    };
  });

  // B02：四段前置 SQL 悬单计数（与 messageCenter 同源）+ 指定段来源明细（可选）
  routes.set('GET page/collaboration/pending', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const counts = await queryPendingSegmentCounts(pool, tenantId);
    const segParam = str(query?.segment);
    let items: unknown[] | undefined;
    let itemTotal: number | undefined;
    if (segParam) {
      if (!segmentById(segParam)) {
        throw pageFail('INVALID_SEGMENT',
          `segment 需为 ${PENDING_SEGMENTS.map((x) => x.id).join('/')}，收到 ${segParam}`, 400);
      }
      const all = await listPendingSourceItems(pool, tenantId, [segParam as PendingSegmentId]);
      const limit = Math.max(1, Math.min(200, num(query?.limit, 20)));
      itemTotal = all.length;
      items = all.slice(0, limit).map((it) => ({
        segment: it.segment,
        sourceKind: it.sourceKind,
        sourceId: it.sourceId,
        sourceVersion: it.sourceVersion,
        label: it.label,
        title: it.title,
        fromRole: it.fromRole,
        toRole: it.toRole,
      }));
    }
    const segments = PENDING_SEGMENTS.map((def) => ({
      id: def.id,
      domain: def.domain,
      title: def.title,
      unit: def.unit,
      count: counts[def.id],
      sourceKinds: def.sourceKinds,
    }));
    return {
      segments,
      counts,
      total: segments.reduce((s, x) => s + x.count, 0),
      asOf: today(),
      ...(segParam ? { segment: segParam, itemTotal, items } : {}),
      note: '四段前置 SQL 与 messageCenter 同源（pending-sources.ts）；悬单任务批次 POST page/collaboration/pending-batch，幂等键 B02-pending-<段>-<来源哈希>。',
    };
  });

  // B02：悬单任务批次（对四段 SQL 命中的真实悬单生成 collaborationTask）
  routes.set('POST page/collaboration/pending-batch', async (input) => {
    return generatePendingBatch(pool, bodyOf(input));
  });

  // B03：四词边界与 5 个派生视图（待办/交接/消息/会话全部是任务本体的只读投影，不建新表）
  routes.set('GET page/collaboration/views', async (input) => {
    const { query } = asPageInput(input);
    const view = str(query?.view) ?? '';
    const params: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(query ?? {})) {
      params[k] = typeof v === 'string' ? v : undefined;
    }
    if (view === 'meta') {
      return { ...describeDerivedViews(), asOf: today() };
    }
    return queryDerivedView(pool, currentTenantId(), view, params);
  });

  routes.set('GET page/collaboration/tasks', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await listKind<Record<string, unknown>>(pool, KIND_COLLABORATION, {
      filters: [['status', str(query?.status)], ['toRole', str(query?.toRole)], ['fromRole', str(query?.fromRole)]],
      page, pageSize,
    });
    return {
      items: r.rows.map((x) => projectCollaborationTask(x.key, x.doc)),
      total: r.total, page, pageSize,
    };
  });

  routes.set('POST page/collaboration/tasks', async (input) => {
    const b = bodyOf(input);
    // B01：六要素校验（来源真实/版本一致/真实在职员工/时限不设默认/独立批准人≠发起人）
    // + 任务/事件/回执同事务写入，实现见 collaboration/task-ontology.ts
    return createCollaborationTask(pool, b);
  });

  routes.set('PATCH page/collaboration/tasks/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    // B01：action=claim / accept 或 status 迁移；每次迁移写 collaboration_event + command_receipt
    return patchCollaborationTask(pool, id, bodyOf(input));
  });

  // ══════════════════════════════════════════════════════════════
  // 6) 配置治理 —— 规则表新建；治理检查用真实数据算违规项
  // ══════════════════════════════════════════════════════════════
  routes.set('GET page/configurationGovernance', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();

    const rules = await listKind<Record<string, unknown>>(pool, KIND_GOVERNANCE_RULE, {
      filters: [['kind', str(query?.kind)], ['status', str(query?.status)]],
      page, pageSize,
    });

    // 真实违规检查：每条都能用 SQL 复核，不是编的
    const chk = await pool.query<{
      mat_nocat: string; order_dirty: string; purchase_dirty: string; mold_nolife: string; doc_pending: string;
    }>(
      `select
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.pubclxx'
            and coalesce(doc->>'cllb','')='')::text mat_nocat,
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
            and (left(coalesce(doc->>'jhsj',''),10) < $2 or left(coalesce(doc->>'jhsj',''),10) > $3))::text order_dirty,
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
            and left(coalesce(doc->>'cgqx',''),10) > $3)::text purchase_dirty,
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx'
            and coalesce(nullif(doc->>'careDays','')::numeric,0) <= 0)::text mold_nolife,
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.docFileDetails'
            and doc->>'fileState'='待审')::text doc_pending`,
      [tenantId, DATE_MIN, DATE_MAX]);

    const c = chk.rows[0];
    const derivedChecks = [
      { id: 'CHK-MAT-NOCAT', name: '物料缺类别', severity: 'medium', violations: Number(c?.mat_nocat ?? 0),
        rule: 'pubclxx.cllb 非空', detail: '类别为空会导致成本/报表归类缺失' },
      { id: 'CHK-ORDER-DATE', name: '订单行交期越界', severity: 'high', violations: Number(c?.order_dirty ?? 0),
        rule: `jhsj 在 ${DATE_MIN} ~ ${DATE_MAX}`, detail: '超出范围的交期会让逾期计算全盘失真' },
      { id: 'CHK-PO-DATE', name: '采购期限越界', severity: 'high', violations: Number(c?.purchase_dirty ?? 0),
        rule: `cgqx <= ${DATE_MAX}`, detail: '现有数据存在 3010 年这类手误日期' },
      { id: 'CHK-EQ-CARE', name: '设备缺保养间隔', severity: 'low', violations: Number(c?.mold_nolife ?? 0),
        rule: 'pubsbxx.careDays > 0', detail: '无间隔则算不出下次保养日' },
      { id: 'CHK-DOC-PENDING', name: '待审文档积压', severity: 'medium', violations: Number(c?.doc_pending ?? 0),
        rule: 'docFileDetails.fileState <> 待审', detail: '待审超过阈值应提醒' },
    ];

    return {
      items: rules.rows.map((r) => ({
        id: r.key,
        name: String(r.doc.name ?? ''),
        kind: String(r.doc.kind ?? ''),
        status: String(r.doc.status ?? 'active'),
        expression: String(r.doc.expression ?? ''),
        description: String(r.doc.description ?? ''),
        updatedAt: String(r.doc.updatedAt ?? ''),
      })),
      total: rules.total, page, pageSize,
      derivedChecks,
      derivedViolations: derivedChecks.reduce((s, x) => s + x.violations, 0),
      note: '规则表为新建（现有数据没有治理规则表）；derivedChecks 是每条都能用 SQL 复核的真实违规统计',
    };
  });

  routes.set('POST page/configurationGovernance', async (input) => {
    const b = bodyOf(input);
    const name = need(str(b.name), 'name');
    const expression = need(str(b.expression), 'expression');
    if (expression.length > 500) throw pageFail('EXPRESSION_TOO_LONG', 'expression 不超过 500 字符', 400);
    const kind = str(b.kind) ?? 'validation';
    if (!['validation', 'threshold', 'transition'].includes(kind)) {
      throw pageFail('INVALID_KIND', `kind 只能是 validation/threshold/transition，收到 ${kind}`, 400);
    }
    const store = storeOf();
    const key = `RULE-${Date.now()}`;
    const now = new Date().toISOString();
    await store.insert(KIND_GOVERNANCE_RULE, key, {
      name, kind, expression, description: str(b.description) ?? '',
      status: 'active', createdAt: now, updatedAt: now,
      createdBy: currentTenantId(), version: '1',
    });
    return { id: key, name, kind, status: 'active' };
  });

  // ══════════════════════════════════════════════════════════════
  // 7) 客户工程资料确认 —— docFileDetails 22 行（无客户字段）
  // ══════════════════════════════════════════════════════════════
  routes.set('GET page/customerConfirm/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const wantStatus = str(query?.status);
    const docType = str(query?.docType);

    const docs = await pool.query<{
      key: string; flow: string; caption: string; version: string; state: string;
      publishedBy: string; uploadedAt: string; fileName: string;
    }>(
      `select key,
              coalesce(doc->>'docFlowId','') flow,
              coalesce(doc->>'fileCaption','') caption,
              coalesce(doc->>'fileVersion','') version,
              coalesce(doc->>'fileState','') state,
              coalesce(doc->>'publishPerson','') publishedBy,
              coalesce(doc->>'fileUploadDate','') uploadedAt,
              coalesce(doc->>'fileSaveName','') fileName
         from records_data where tenant_id=$1 and kind='legacy.full.docFileDetails'
        order by 7 desc limit 500`, [tenantId]);

    const store = storeOf();
    const confirms = await listKind<Record<string, unknown>>(pool, KIND_CUSTOMER_CONFIRM, { page: 1, pageSize: 2000 });
    const cMap = new Map(confirms.rows.map((r) => [r.key, r.doc]));

    const items = docs.rows.map((d) => {
      const cf = cMap.get(d.key);
      // docType 从标题前缀取（老库无类型字段，标题里带"计量确认-2023"这种）
      const type = d.caption.split('-')[0] ?? '';
      return {
        id: d.key,
        customerCode: '',
        customerName: '',
        customerMissing: true,
        projectCode: d.flow,
        projectName: d.caption,
        docType: type,
        docNo: d.flow,
        version: d.version,
        status: cf ? 'CONFIRMED' : (d.state === '已审' ? 'ARCHIVED' : 'DRAFT'),
        confirmedBy: cf ? String(cf.confirmedBy ?? '') : null,
        confirmedAt: cf ? String(cf.confirmedAt ?? '') : null,
        updatedAt: d.uploadedAt,
        fileName: d.fileName,
        reviewState: d.state,
        publishedBy: d.publishedBy,
      };
    }).filter((x) => (wantStatus ? x.status === wantStatus : true))
      .filter((x) => (docType ? x.docType === docType : true));

    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length, page, pageSize,
      docTypes: [...new Set(items.map((x) => x.docType).filter(Boolean))],
      note: 'docFileDetails 无客户字段（实测），customerCode/customerName 一律留空并标 customerMissing；docType 由标题前缀推导',
    };
  });

  routes.set('POST page/customerConfirm/{}/confirm', async (input) => {
    const docId = need(paramsOf(input)['0'], 'docId');
    const b = bodyOf(input);
    const hit = await pool.query<{ caption: string; flow: string; version: string; state: string }>(
      `select coalesce(doc->>'fileCaption','') caption, coalesce(doc->>'docFlowId','') flow,
              coalesce(doc->>'fileVersion','') version, coalesce(doc->>'fileState','') state
         from records_data where tenant_id=$1 and kind='legacy.full.docFileDetails' and key=$2 limit 1`,
      [currentTenantId(), docId]);
    if (hit.rowCount === 0) throw pageFail('DOC_NOT_FOUND', `文档 ${docId} 不存在`, 404);
    const doc = hit.rows[0]!;
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_CUSTOMER_CONFIRM, docId);
    if (cur) {
      return { docId, status: 'CONFIRMED', confirmedAt: String(cur.doc.confirmedAt ?? ''), idempotent: true };
    }
    const now = new Date().toISOString();
    await store.insert(KIND_CUSTOMER_CONFIRM, docId, {
      docId, projectCode: doc.flow, projectName: doc.caption, version: doc.version,
      docType: doc.caption.split('-')[0] ?? '',
      status: 'CONFIRMED', confirmedBy: currentTenantId(), confirmedAt: now,
      remark: str(b.remark) ?? '', requestId: str(b.requestId) ?? '', version1: '1',
      _legacyRef: { kind: 'legacy.full.docFileDetails', key: docId },
    });
    return { docId, status: 'CONFIRMED', confirmedAt: now, idempotent: false };
  });

  // ══════════════════════════════════════════════════════════════
  // 8) 车间观察 —— 老库无表，新建；车间维度来自 pubbmxx
  // ══════════════════════════════════════════════════════════════
  routes.set('GET shop-observations', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await listKind<Record<string, unknown>>(pool, KIND_SHOP_OBSERVATION, {
      filters: [['shopId', str(query?.shopId)], ['status', str(query?.status)], ['observer', str(query?.observer)]],
      page, pageSize,
    });
    const kw = str(query?.keyword)?.toLowerCase();
    const items = r.rows.map((x) => ({
      id: x.key,
      shopId: String(x.doc.shopId ?? ''),
      title: String(x.doc.title ?? ''),
      detail: String(x.doc.detail ?? ''),
      status: String(x.doc.status ?? 'open'),
      observer: String(x.doc.observer ?? ''),
      observedAt: String(x.doc.observedAt ?? ''),
      createdAt: String(x.doc.createdAt ?? ''),
      updatedAt: String(x.doc.updatedAt ?? ''),
    })).filter((x) => (kw ? `${x.title}${x.detail}`.toLowerCase().includes(kw) : true));
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length, page, pageSize,
      byStatus: {
        open: items.filter((x) => x.status === 'open').length,
        in_progress: items.filter((x) => x.status === 'in_progress').length,
        closed: items.filter((x) => x.status === 'closed').length,
      },
    };
  });

  routes.set('POST shop-observations', async (input) => {
    const b = bodyOf(input);
    const shopId = need(str(b.shopId), 'shopId');
    const title = need(str(b.title), 'title');
    const dept = await pool.query<{ bmmc: string }>(
      `select coalesce(doc->>'bmmc','') bmmc from records_data
        where tenant_id=$1 and kind='legacy.full.pubbmxx' and doc->>'bmdm'=$2 limit 1`,
      [currentTenantId(), shopId]);
    if (dept.rowCount === 0) {
      throw pageFail('SHOP_NOT_FOUND', `车间/部门 ${shopId} 不存在（pubbmxx 26 个部门）`, 404);
    }
    const store = storeOf();
    const key = `OBS-${Date.now()}`;
    const now = new Date().toISOString();
    await store.insert(KIND_SHOP_OBSERVATION, key, {
      shopId, shopName: dept.rows[0]?.bmmc ?? '', title,
      detail: str(b.detail) ?? '', status: 'open',
      observer: str(b.observer) ?? currentTenantId(),
      observedAt: str(b.observedAt) ?? now,
      createdAt: now, updatedAt: now, version: '1',
    });
    return { id: key, status: 'open', shopName: dept.rows[0]?.bmmc ?? '' };
  });

  routes.set('PATCH shop-observations/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const b = bodyOf(input);
    const to = need(str(b.status), 'status').toLowerCase();
    const ALLOWED = ['open', 'in_progress', 'closed'];
    if (!ALLOWED.includes(to)) {
      throw pageFail('INVALID_STATUS', `status 只能是 ${ALLOWED.join('/')}，收到 ${to}`, 400);
    }
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_SHOP_OBSERVATION, id);
    if (!cur) throw pageFail('NOT_FOUND', `车间观察 ${id} 不存在`, 404);
    await store.put(KIND_SHOP_OBSERVATION, id, {
      ...cur.doc, status: to, updatedAt: new Date().toISOString(),
      version: String(Number(cur.doc.version ?? 1) + 1),
    });
    return { id, status: to };
  });

  // ══════════════════════════════════════════════════════════════
  // 9) 模具交接 —— 模具必须在 mjsyjl 里真实用过
  // ══════════════════════════════════════════════════════════════
  routes.set('GET tooling/handovers', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await listKind<Record<string, unknown>>(pool, KIND_TOOLING_HANDOVER, {
      filters: [['moldCode', str(query?.moldCode)], ['status', str(query?.status)]],
      page, pageSize,
    });
    return {
      items: r.rows.map((x) => ({
        id: x.key,
        moldCode: String(x.doc.moldCode ?? ''),
        moldName: String(x.doc.moldName ?? ''),
        fromOwner: String(x.doc.fromOwner ?? ''),
        toOwner: String(x.doc.toOwner ?? ''),
        handoverAt: String(x.doc.handoverAt ?? ''),
        status: String(x.doc.status ?? 'pending'),
        remark: String(x.doc.remark ?? ''),
      })),
      total: r.total, page, pageSize,
    };
  });

  routes.set('POST tooling/handovers', async (input) => {
    const b = bodyOf(input);
    const moldCode = need(str(b.moldCode), 'moldCode');
    const toOwner = need(str(b.toOwner), 'toOwner');
    const hit = await pool.query<{ c: string; cldm: string }>(
      `select count(*)::text c, max(coalesce(doc->>'cldm','')) cldm from records_data
        where tenant_id=$1 and kind='legacy.full.mjsyjl' and doc->>'mjbh'=$2`,
      [currentTenantId(), moldCode]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('MOLD_NOT_FOUND', `模具 ${moldCode} 不存在（mjsyjl 无使用记录）`, 404);
    }
    const store = storeOf();
    const key = `HO-${moldCode}-${Date.now()}`;
    const now = new Date().toISOString();
    await store.insert(KIND_TOOLING_HANDOVER, key, {
      moldCode, moldName: str(b.moldName) ?? '',
      fromOwner: str(b.fromOwner) ?? '', toOwner,
      handoverAt: str(b.handoverAt) ?? now,
      status: 'pending', remark: str(b.remark) ?? '',
      createdAt: now, createdBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.mjsyjl', key: moldCode },
    });
    return { id: key, moldCode, toOwner, status: 'pending' };
  });

  // ══════════════════════════════════════════════════════════════
  // 10) 订单详情 —— khddml 单头 + khddnr 行（客户只有单头有）
  // ══════════════════════════════════════════════════════════════
  routes.set('GET orders/{}', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const tenantId = currentTenantId();
    const head = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddml' and doc->>'wfddbh'=$2 limit 1`,
      [tenantId, orderNo]);
    if (head.rowCount === 0) throw pageFail('ORDER_NOT_FOUND', `订单 ${orderNo} 不存在`, 404);
    const h = head.rows[0]!.doc;

    const lines = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr' and doc->>'wfddbh'=$2
        order by case when coalesce(doc->>'cx','') ~ '^[0-9]+$' then (doc->>'cx')::int else 999999 end`,
      [tenantId, orderNo]);

    const names = await customerNames(pool);
    const khdm = String(h.khdm ?? '');
    return {
      orderNo,
      customerCode: khdm,
      customerName: names.get(khdm) ?? '',
      customerMissing: !names.has(khdm),
      statusRaw: String(h.zt ?? ''),
      orderDate: String(h.dhsj ?? ''),
      dueDate: String(h.jhsj ?? ''),
      orderType: String(h.dhfs ?? ''),
      taxFlag: String(h.orderTaxFlag ?? ''),
      totalWeight: round2(n(h.dhzzl)),
      lineCount: lines.rowCount,
      lastEditedAt: String(h.lastEditKhddbhDate ?? ''),
      relatedOrderNo: String(h.relationAdvanceWfddbh ?? ''),
      lines: lines.rows.map((r) => ({
        lineNo: String(r.doc.cx ?? ''),
        productCode: String(r.doc.cpdm ?? ''),
        customerProductCode: String(r.doc.khcpdm ?? ''),
        customerProductName: String(r.doc.khcpmc ?? ''),
        // mz 实测是数值（0.478 这种，疑似米重/单支重），库内无字典 → 原样返回，不硬当名称
        mzRaw: r.doc.mz === undefined || r.doc.mz === null ? null : String(r.doc.mz),
        modelNo: String(r.doc.pmno ?? ''),
        color: String(r.doc.iColor ?? ''),
        length: n(r.doc.iLength),
        orderedQty: round2(n(r.doc.dhsl)),
        plannedShipQty: round2(n(r.doc.jhfhsl)),
        shippedQty: round2(n(r.doc.sjfhsl)),
        finishedQty: round2(n(r.doc.finishsl)),
        // khddnr 实测列：dhjg 订货价格（没有 dj/hj）→ 金额按 数量×单价 现算
        unitPrice: round2(n(r.doc.dhjg)),
        amount: round2(n(r.doc.dhsl) * n(r.doc.dhjg)),
        dueDate: String(r.doc.jhsj ?? ''),
        priceType: n(r.doc.priceType),
      })),
      note: 'khddnr 无客户字段（19,959 行全空），客户取单头 khddml.khdm；产品编码优先 cpdm（与型材号同体系）',
    };
  });

  return routes;
}
