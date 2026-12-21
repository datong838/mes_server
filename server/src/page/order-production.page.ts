/**
 * order-production.page.ts —— 订单/销售/生产三族共 14 条"前端已写死、后端空着"的路径
 *
 * 覆盖页面（路径与前端常量严格一致）：
 *   orderAssistCompare            page/orderAssistCompare(+decision)
 *   orderBatchReview              page/orderBatchReview
 *   orderChangeScope              page/orderChangeScope
 *   orderSecondDelivery           page/orderSecondDelivery/list(+prepare)
 *   salesFeeSettlement            page/salesFeeSettlement/list(+settle)
 *   salesDemand                   demand/authorizeDraft
 *   productionAllocation          production/demands(+allocations)
 *   productionRemainder           production-remainder
 *   productionTaskRoute           production/task/page(+report)
 *   reviewOrderWalkthrough        orders/{}/walkthrough(+steps/{}/visit)
 *   salesHandoff                  d/page/salesHandoff
 *
 * ## 真实数据（实测）
 *   khddml 11,149（订单头：wfddbh / khddbh / khdm / zt / dhsj / jhsj）
 *   khddnr 19,959（订单行：dhsl 订货 / jhfhsl 计划发 / sjfhsl 实发 / finishsl 完工；cpdm 产品型材号）
 *   fhdml 20,823 + fhdnr 24,801（发货通知，一批 = 一个 fhdh）
 *   xsfhdml 7,359 + xsfhdnr 31,661（发货执行，jhfhdh 指回通知单）
 *
 * ## 三条口径
 *   ① 「批次」= 一张发货通知单（fhdh）。同一订单可拆多批，`fhdnr.ddbh` 指回订单。
 *   ② 「二次发货」= 同一订单先发了一部分（sjfhsl>0 且 <dhsl），余量再发。
 *      老系统没有"二次发货"概念，靠 djfhsl 差额体现 —— 本模块按差额算，不新建单据。
 *   ③ 销售费用（other_sellfee_*）**0 行**，所以 `salesFeeSettlement` 是纯新建实体，
 *      首次调用必然空列表；不编造历史费用。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { KIND_ORDER } from './legacy-write.page.js';
import { queryConfirmedDemandLines } from './demand-shared.js';

export interface OrderProdRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const ORDER_PRODUCTION_PAGES: OrderProdRouteDef[] = [
  { path: 'page/orderAssistCompare', method: 'GET', kind: 'query' },
  { path: 'page/orderAssistCompare/decision', method: 'POST', kind: 'command' },
  { path: 'page/orderBatchReview', method: 'GET', kind: 'query' },
  { path: 'page/orderChangeScope', method: 'GET', kind: 'query' },
  { path: 'page/orderSecondDelivery/list', method: 'GET', kind: 'query' },
  { path: 'page/orderSecondDelivery/prepare', method: 'POST', kind: 'command' },
  { path: 'page/salesFeeSettlement/list', method: 'GET', kind: 'query' },
  { path: 'page/salesFeeSettlement/settle', method: 'POST', kind: 'command' },
  { path: 'demand/authorizeDraft', method: 'POST', kind: 'command' },
  { path: 'production/demands', method: 'GET', kind: 'query' },
  { path: 'production/demand-lines', method: 'GET', kind: 'query' },
  { path: 'production/demand-pool', method: 'GET', kind: 'query' },
  { path: 'production/allocations', method: 'POST', kind: 'command' },
  { path: 'production-remainder', method: 'GET', kind: 'query' },
  { path: 'production/task/page', method: 'GET', kind: 'query' },
  { path: 'production/task/report', method: 'POST', kind: 'command' },
  { path: 'orders/{}/walkthrough', method: 'GET', kind: 'query' },
  { path: 'orders/{}/walkthrough/steps/{}/visit', method: 'POST', kind: 'command' },
  { path: 'd/page/salesHandoff', method: 'GET', kind: 'query' },
];

export const KIND_ASSIST_DECISION = 'orderAssistDecision';
export const KIND_SALES_FEE = 'salesFeeSettlement';
export const KIND_PROD_ALLOCATION = 'productionAllocation';
export const KIND_ORDER_WALKTHROUGH = 'orderWalkthrough';
export const KIND_SALES_HANDOFF = 'salesHandoff';

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

/** 订单行聚合（一次查完，供多个接口复用）。 */
async function orderLines(pool: Pool): Promise<Map<string, Array<Record<string, unknown>>>> {
  const r = await pool.query<{ doc: Record<string, unknown> }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.khddnr'`,
    [currentTenantId()]);
  const map = new Map<string, Array<Record<string, unknown>>>();
  for (const row of r.rows) {
    const k = String(row.doc.wfddbh ?? '').trim();
    if (!k) continue;
    const arr = map.get(k) ?? [];
    arr.push(row.doc);
    map.set(k, arr);
  }
  return map;
}

async function customerMap(pool: Pool): Promise<Map<string, string>> {
  const r = await pool.query<{ doc: Record<string, unknown> }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`,
    [currentTenantId()]);
  return new Map(r.rows.map((x) => [String(x.doc.khdm ?? ''), String(x.doc.khqc ?? x.doc.khjc ?? '')]));
}

/** 工号 → 姓名（pubygxx 1,026 人，ygdm/ygxm 全有值）。用于「申请人」「操作人」这类只有工号的人员列。 */
async function personMap(pool: Pool): Promise<Map<string, string>> {
  const r = await pool.query<{ doc: Record<string, unknown> }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'`,
    [currentTenantId()]);
  return new Map(r.rows.map((x) => [String(x.doc.ygdm ?? '').trim(), String(x.doc.ygxm ?? '').trim()]));
}

export function createOrderProductionHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 订单辅助对比：订货/计划发/实发/完工 四值并排 ────────────
  routes.set('GET page/orderAssistCompare', async (input) => {
    const { query } = asPageInput(input);
    const orderId = str(query?.orderId) ?? str(query?.orderNo);
    if (!orderId) throw pageFail('MISSING_FIELD', '缺少参数 orderId', 400);
    const lines = await orderLines(pool);
    const ls = lines.get(orderId.trim()) ?? [];
    if (ls.length === 0) throw pageFail('NOT_FOUND', `订单 ${orderId} 没有明细行`, 404);
    const items: Array<Record<string, unknown>> = [];
    for (const [i, l] of ls.entries()) {
      const lineNo = n(l.cx, i + 1);
      const ordered = n(l.dhsl);
      const planned = n(l.jhfhsl);
      const shipped = n(l.sjfhsl);
      const finished = n(l.finishsl);
      const push = (field: string, expected: number, actual: number, unit: string): void => {
        const diff = round2(actual - expected);
        items.push({
          itemId: `${orderId}-${lineNo}-${field}`,
          field: `${field}（行 ${lineNo}）`,
          expected, actual, difference: diff,
          status: expected === 0 ? 'NO_BASELINE' : diff === 0 ? 'MATCH' : diff > 0 ? 'OVER' : 'SHORT',
          suggestion: expected === 0 ? '无基准值，需人工确认'
            : diff > 0 ? `实际超出 ${diff}${unit}，核对是否串批`
              : diff < 0 ? `实际少 ${Math.abs(diff)}${unit}，需补发或核销`
                : '一致',
          unit,
        });
      };
      push('订货vs实发', ordered, shipped, 'kg');
      push('计划发vs实发', planned, shipped, 'kg');
      push('订货vs完工', ordered, finished, 'kg');
    }
    return {
      orderId, items,
      summary: {
        lineCount: ls.length,
        matched: items.filter((x) => x.status === 'MATCH').length,
        over: items.filter((x) => x.status === 'OVER').length,
        short: items.filter((x) => x.status === 'SHORT').length,
        noBaseline: items.filter((x) => x.status === 'NO_BASELINE').length,
      },
    };
  });

  routes.set('POST page/orderAssistCompare/decision', async (input) => {
    const b = bodyOf(input);
    const orderId = need(str(b.orderId), 'orderId');
    const itemId = need(str(b.itemId), 'itemId');
    const decision = need(str(b.decision), 'decision');
    if (!['accept', 'reject', 'recheck'].includes(decision)) {
      throw pageFail('INVALID_DECISION', `decision 只能是 accept/reject/recheck：${decision}`, 400);
    }
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddml' and btrim(doc->>'wfddbh')=$2`,
      [currentTenantId(), orderId.trim()]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `订单 ${orderId} 不存在`, 404);
    const store = storeOf();
    const key = itemId;
    await store.put(KIND_ASSIST_DECISION, key, {
      orderId, itemId, decision,
      comment: str(b.comment) ?? '',
      appliedAt: new Date().toISOString(), appliedBy: currentTenantId(),
      version: '1',
    });
    return { ok: true, appliedAt: new Date().toISOString() };
  });

  // ── 2) 批次审核：一批 = 一张发货通知单 ───────────────────────
  routes.set('GET page/orderBatchReview', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const heads = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'fhdml',
      keyword: { fields: ['fhdh', 'khdm', 'bmdm'], value: kw },
      orderBy: { field: 'fhrq', dir: 'desc' },
      page, pageSize,
    });
    const nos = heads.items.map((h) => String(h.fhdh ?? '').trim()).filter(Boolean);
    const linesByNo = new Map<string, Array<Record<string, unknown>>>();
    if (nos.length) {
      const lr = await pool.query<{ doc: Record<string, unknown> }>(
        `select doc from records_data where tenant_id=$1 and kind='legacy.full.fhdnr'
            and btrim(doc->>'fhdh') = any($2::text[])
          order by (doc->>'cx')::int nulls last`, [tenantId, nos]);
      for (const row of lr.rows) {
        const k = String(row.doc.fhdh ?? '').trim();
        const arr = linesByNo.get(k) ?? [];
        arr.push(row.doc);
        linesByNo.set(k, arr);
      }
    }
    const cust = await customerMap(pool);
    const store = storeOf();
    const reviews = await store.list<Record<string, unknown>>('orderBatchReviewDecision', { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const revMap = new Map(reviews.map((r) => [r.key, r.doc]));
    const items = heads.items.map((h) => {
      const no = String(h.fhdh ?? '').trim();
      const ls = linesByNo.get(no) ?? [];
      let planKg = 0;
      let shippedKg = 0;
      for (const l of ls) {
        planKg += n(l.fhsl);
        shippedKg += n(l.sjfhsl);
      }
      const rev = revMap.get(no) as { status?: string } | undefined;
      return {
        batchId: no,
        batchNo: no,
        orderNo: String(ls[0]?.ddbh ?? ''),
        customerName: cust.get(String(h.khdm ?? '')) ?? String(h.khdm ?? ''),
        plannedDeliveryDate: String(h.fhrq ?? ''),
        status: rev ? String(rev.status ?? 'PENDING')
          : shippedKg >= planKg && planKg > 0 ? 'SHIPPED' : shippedKg > 0 ? 'PARTIAL' : 'PLANNED',
        planKg: round2(planKg),
        shippedKg: round2(shippedKg),
        lines: ls.map((l, i) => ({
          lineId: `${no}-${String(l.cx ?? i + 1)}`,
          sku: String(l.wldm ?? ''),
          productName: String(l.iColor ?? ''),
          orderedQty: n(l.fhsl),
          deliveredQty: n(l.sjfhsl),
          pendingQty: round2(Math.max(0, n(l.fhsl) - n(l.sjfhsl))),
          unit: 'kg',
        })),
      };
    });
    return { items, total: heads.total, page, pageSize };
  });

  // ── 3) 订单变更范围（交期/单号变更痕迹）─────────────────────
  routes.set('GET page/orderChangeScope', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'
          and (coalesce(doc->>'lastEditKhddbhDate','') <> '' or coalesce(doc->>'relationAdvanceWfddbh','') <> '')
          ${kw ? 'and (coalesce(doc->\'wfddbh\',\'\') ilike $2 or coalesce(doc->\'khddbh\',\'\') ilike $2)' : ''}
        order by coalesce(doc->>'lastEditKhddbhDate','') desc
        limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'
          and (coalesce(doc->>'lastEditKhddbhDate','') <> '' or coalesce(doc->>'relationAdvanceWfddbh','') <> '')`,
      [tenantId]);
    const cust = await customerMap(pool);
    // 2026-12-05 更正：申请人原标「老库无」，实际是我把键名写成了 zdr（khddml 里没有这个键，0/11,149）。
    // 真实键是 zdrdm（制单人代码）11,149/11,149 全有值，join pubygxx.ygdm 取姓名（杨淼 / 王亚楠…）。
    const persons = await personMap(pool);
    const items = r.rows.map((x) => ({
      id: String(x.doc.wfddbh ?? ''),
      orderNo: String(x.doc.wfddbh ?? ''),
      customerName: cust.get(String(x.doc.khdm ?? '')) ?? '',
      // 批次：老库订单主表(khddml)与明细(khddnr)都没有批次/炉号字段，只有 pmno（排模号）——
      // 「批次」到底指炉号还是排模号属业务口径，不擅自拿 pmno 顶替，保持空并由页面标注。
      batchNo: '',
      originalDeliveryDate: String(x.doc.dhsj ?? '').slice(0, 10),
      changedDeliveryDate: String(x.doc.jhsj ?? '').slice(0, 10),
      reason: String(x.doc.relationAdvanceWfddbh ?? '') ? '关联前置单' : '客户单号变更',
      status: 'RECORDED',
      lastEditedAt: String(x.doc.lastEditKhddbhDate ?? ''),
      // 2026-12-05：页面「申请时间」读 requestedAt；老库没有改单申请单，只有订单主表的「最后改单日期」
      requestedAt: String(x.doc.lastEditKhddbhDate ?? ''),
      requestedBy: persons.get(String(x.doc.zdrdm ?? '').trim()) ?? '',
      requestedByCode: String(x.doc.zdrdm ?? ''),
      customerOrderNo: String(x.doc.khddbh ?? ''),
    }));
    return {
      items, total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      note: '现有数据没有变更单表；本页按 khddml 的 lastEditKhddbhDate / relationAdvanceWfddbh 两个真实痕迹列出变更范围',
    };
  });

  // ── 4) 二次发货：首发后余量 ────────────────────────────────
  routes.set('GET page/orderSecondDelivery/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    // 排序下推（2026-12-10 Q22）：页面按订单号/交期/未交量排序必须是全库排序，
    // 不能只排当前页——那样翻页后顺序就乱了（与「假全量」同类问题）。
    const sortKey = String(query?.sort ?? '');
    const orderSql =
      sortKey === 'pending'
        ? `coalesce(sum(nullif(doc->>'dhsl','')::numeric),0) - coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) desc, 1`
        : sortKey === 'order'
          ? '1 desc'
          : '5 asc, 1';
    // 按订单聚合：订货量 vs 已发 → 有余量的才是"可二次发货"
    const r = await pool.query<{
      wfddbh: string; khdm: string; ordered: string; shipped: string; last: string;
    }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh, '' khdm,
              coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text ordered,
              coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)::text shipped,
              max(coalesce(doc->>'jhsj','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
          ${kw ? "and coalesce(doc->>'wfddbh','') ilike $2" : ''}
        group by 1
        having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) > 0
           and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) < coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)
        order by ${orderSql} limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from (
         select 1 from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
          group by btrim(coalesce(doc->>'wfddbh',''))
         having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) > 0
            and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) < coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)
       ) t`, [tenantId]);
    const cust = await customerMap(pool);
    // P10/F33：未交订单真实汇总（页面原为 100/70/30 吨静态假数）。口径同上方 having 条件。
    const sumR = await pool.query<{ c: string; ordered: string; shipped: string; pending: string }>(
      `select count(*)::text c,
              coalesce(sum(t.ordered),0)::text ordered,
              coalesce(sum(t.shipped),0)::text shipped,
              coalesce(sum(t.ordered - t.shipped),0)::text pending
         from (
           select coalesce(sum(nullif(doc->>'dhsl','')::numeric),0) ordered,
                  coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) shipped
             from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
            group by btrim(coalesce(doc->>'wfddbh',''))
           having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) > 0
              and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) < coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)
         ) t`, [tenantId]);
    const sumRow = sumR.rows[0] ?? {};
    const summary = {
      pendingOrders: Number(sumRow.c ?? 0),
      orderedQty: round2(Number(sumRow.ordered ?? 0)),
      shippedQty: round2(Number(sumRow.shipped ?? 0)),
      pendingQty: round2(Number(sumRow.pending ?? 0)),
    };

    const meta = await pool.query<{ wfddbh: string; khdm: string }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh, coalesce(doc->>'khdm','') khdm
         from records_data where tenant_id=$1 and kind='legacy.full.khddml'`, [tenantId]);
    const metaMap = new Map(meta.rows.map((m) => [m.wfddbh, m.khdm]));
    const store = storeOf();
    const preps = await store.list<Record<string, unknown>>('secondDeliveryPrep', { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const prepSet = new Set(preps.map((p) => p.key));
    const rows = r.rows.map((x) => {
      const ordered = round2(Number(x.ordered));
      const shipped = round2(Number(x.shipped));
      return {
        orderId: x.wfddbh,
        orderNo: x.wfddbh,
        customerName: cust.get(metaMap.get(x.wfddbh) ?? '') ?? '',
        firstDeliveredQty: shipped,
        pendingQty: round2(ordered - shipped),
        changeApplied: false,
        shipmentReady: prepSet.has(x.wfddbh),
        updatedAt: x.last,
      };
    });
    return { rows, total: Number(cnt.rows[0]?.c ?? 0), page, pageSize, summary };
  });

  routes.set('POST page/orderSecondDelivery/prepare', async (input) => {
    const b = bodyOf(input);
    const orderId = need(str(b.orderId), 'orderId');
    const qty = n(b.qty);
    if (qty <= 0) throw pageFail('INVALID_QTY', 'qty 必须 > 0', 400);
    const agg = await pool.query<{ ordered: string; shipped: string }>(
      `select coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text ordered,
              coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)::text shipped
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
           and btrim(coalesce(doc->>'wfddbh',''))=$2`, [currentTenantId(), orderId.trim()]);
    if (!agg.rowCount || Number(agg.rows[0].ordered) === 0) {
      throw pageFail('ORDER_NOT_FOUND', `订单 ${orderId} 无明细行`, 404);
    }
    const remain = round2(Number(agg.rows[0].ordered) - Number(agg.rows[0].shipped));
    if (qty > remain) {
      throw pageFail('OVER_REMAIN', `订单 ${orderId} 剩余可发 ${remain}，本次准备 ${qty} 超出`, 409);
    }
    const store = storeOf();
    const shipmentId = `SD-${orderId}-${Date.now()}`;
    await store.put('secondDeliveryPrep', orderId, {
      shipmentId, orderId, qty: round2(qty), remainBefore: remain,
      status: 'prepared',
      createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.khddnr', key: orderId },
    });
    return { shipmentId, orderId, qty: round2(qty), status: 'prepared', remainAfter: round2(remain - qty) };
  });

  // ── 5) 销售费用结算（老表 0 行 → 纯新建）───────────────────
  routes.set('GET page/salesFeeSettlement/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_SALES_FEE];
    for (const [f, v] of [['status', str(query?.status)]] as const) {
      if (v === undefined) continue;
      args.push(v);
      where.push(`doc->>'${f}' = $${args.length}`);
    }
    const whereSql = where.join(' and ');
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, args);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${whereSql} order by updated_at desc
        limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    return {
      items: rows.rows.map((r) => ({ id: r.key, ...r.doc })),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
      note: '现有数据 other_sellfee_catalog/details 均 0 行，本页数据全部来自本系统记录 salesFeeSettlement',
    };
  });

  routes.set('POST page/salesFeeSettlement/settle', async (input) => {
    const b = bodyOf(input);
    const id = str(b.id) ?? str(b.settlementNo);
    if (id) {
      const store = storeOf();
      const cur = await store.get<Record<string, unknown>>(KIND_SALES_FEE, id);
      if (!cur) throw pageFail('NOT_FOUND', `费用结算单 ${id} 不存在`, 404);
      if (String(cur.doc.status) === 'settled') return { id, ...cur.doc, replayed: true };
      const next = String(Number(cur.doc.version ?? 1) + 1);
      const up = await store.patch<Record<string, unknown>>(KIND_SALES_FEE, id, String(cur.doc.version ?? 1), (d) => ({
        ...d, status: 'settled', settledAt: new Date().toISOString(), version: next,
      }));
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      return { id, ...up };
    }
    // 没 id 就新建一张（前端 settle 也用于登记）
    const customerName = need(str(b.customerName), 'customerName');
    const amount = n(b.amount);
    if (amount === 0) throw pageFail('INVALID_AMOUNT', 'amount 不能为 0', 400);
    const store = storeOf();
    const settlementNo = str(b.settlementNo) ?? `SFS-${Date.now()}`;
    if (await store.has(KIND_SALES_FEE, settlementNo)) {
      throw pageFail('ALREADY_EXISTS', `费用结算单 ${settlementNo} 已存在`, 409);
    }
    const doc = {
      settlementNo, customerName,
      feeType: str(b.feeType) ?? 'other',
      amount: round2(amount), currency: 'CNY',
      status: 'settled',
      acceptanceProvenanceId: str(b.acceptanceProvenanceId) ?? '',
      createdAt: new Date().toISOString(), settledAt: new Date().toISOString(),
      createdBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_SALES_FEE, settlementNo, doc);
    return { id: settlementNo, ...doc };
  });

  // ── 6) 销售需求授权（demand/authorizeDraft）──────────────────
  routes.set('POST demand/authorizeDraft', async (input) => {
    const b = bodyOf(input);
    const demandId = need(str(b.demandId), 'demandId');
    const operator = str(b.operator) ?? currentTenantId();
    // 需求必须对应真实订单（订单号或客户单号）
    const hit = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.khddml'
          and (btrim(coalesce(doc->>'wfddbh',''))=$2 or btrim(coalesce(doc->>'khddbh',''))=$2) limit 1`,
      [currentTenantId(), demandId.trim()]);
    if (!hit.rowCount) throw pageFail('DEMAND_NOT_FOUND', `需求/订单 ${demandId} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>('salesDemandAuthorization', demandId);
    if (existing) {
      return { demandId, status: String(existing.doc.status ?? 'AUTHORIZED'), authorizedAt: String(existing.doc.authorizedAt ?? ''), replayed: true };
    }
    const authorizedAt = new Date().toISOString();
    await store.insert('salesDemandAuthorization', demandId, {
      demandId, operator,
      remark: str(b.remark) ?? '',
      status: 'AUTHORIZED', authorizedAt, version: '1',
      _legacyRef: { kind: 'legacy.full.khddml', key: demandId },
    });
    return { demandId, status: 'AUTHORIZED', authorizedAt };
  });

  // ── 7) 生产需求 + 分配 ────────────────────────────────────
  /**
   * 生产需求（按 排模号+产品代码 归集订单行的订货量）
   *
   * 2026-12-04 核实的三条口径事实：
   *   ① **`khddnr.finishsl`（完工数量）19,959 行全是空串、全库 0 行有值**。
   *      所以原来用 `dhsl > finishsl` 筛「未完工」等于筛「全部订单行」——
   *      需求总量 692.4 万 kg 就是订单订货总量，不是剩余未完工量。
   *      完工进度只能看报工（produceFinishDetails），本接口不给完工率。
   *   ② 780 个需求组、521 个产品，产品名可从 wlmz 100% 补上（wlxh 全命中）。
   *      原来 `productName` 填的是 pmno（排模号，只有 41 个不同值且 43% 为空），
   *      把排模号当产品名是错位。
   *   ③ 派工记录在新实体（KIND_PROD_ALLOCATION），当前 0 条 —— 780 组全部未派工。
   */
  // X21 · 正向需求行池（需求列表换源）：与排期池同口径
  // khddml.zt='05' join khddnr，dhsl>0 且 dhsl>sjfhsl；状态按 在制未完>已产未发>已派工>已排期>未进车间 判定
  routes.set('GET production/demand-pool', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 20)));
    const view = ['all', 'wip', 'produced', 'dispatched', 'planned', 'pending', 'overdue'].includes(String(query?.view ?? ''))
      ? String(query?.view) : 'all';
    const kw = (str(query?.keyword) ?? '').trim().toLowerCase();
    const khdm = (str(query?.customer) ?? '').trim();
    const oneId = (str(query?.id) ?? '').trim();

    // B113 · 口径 SQL 抽共享模块 demand-shared（与 demand-lines 同一份，防口径漂移）
    const r = await queryConfirmedDemandLines(pool);

    // 在制未完 / 已产未发 键：(产品|计划支数)
    const openR = await pool.query<{ k: string }>(
      `select distinct btrim(doc->>'cpdm') || '|' || coalesce(nullif(doc->>'ypcsl','')::numeric,0)::text k
         from records_data where tenant_id = $1::uuid and kind = 'legacy.full.khddPmDetails'
          and coalesce(nullif(doc->>'ypcsl','')::numeric,0) > 0
          and coalesce(nullif(doc->>'ywgsl','')::numeric,0) < coalesce(nullif(doc->>'ypcsl','')::numeric,0)`,
      [tenantId],
    ).catch(() => ({ rows: [] as Array<{ k: string }> }));
    const doneR = await pool.query<{ k: string }>(
      `select distinct btrim(doc->>'cpdm') || '|' || coalesce(nullif(doc->>'ypcsl','')::numeric,0)::text k
         from records_data where tenant_id = $1::uuid and kind = 'legacy.full.khddPmDetails'
          and coalesce(nullif(doc->>'ypcsl','')::numeric,0) > 0
          and coalesce(nullif(doc->>'ywgsl','')::numeric,0) >= coalesce(nullif(doc->>'ypcsl','')::numeric,0)`,
      [tenantId],
    ).catch(() => ({ rows: [] as Array<{ k: string }> }));
    const openKeys = new Set(openR.rows.map((x) => x.k));
    const doneKeys = new Set(doneR.rows.map((x) => x.k));

    // 排期：schedulePlanDay/Release assignments[].orderId
    // 性能：原用 jsonb_array_elements 把每行 assignments（单 doc 可达 1MB / 1431 元素）展开成上千 SQL 行，
    // 再 distinct，实测 ~2s。改用 jsonb_path_query_array 在服务端一次提取 orderId 数组（同样数据 ~8ms），
    // 语义不变（orderId→date 配对），只是不再产生中间展开行。
    const planR = await pool.query<{ d: string; ids: string[] }>(
      `select left(doc->>'date',10) d, jsonb_path_query_array(doc->'assignments', '$.orderId') ids
         from records_data
        where tenant_id = $1::uuid and kind in ('schedulePlanDay','schedulePlanRelease')
          and jsonb_typeof(doc->'assignments') = 'array'`,
      [tenantId],
    ).catch(() => ({ rows: [] as Array<{ d: string; ids: string[] }> }));
    const planMap = new Map<string, string[]>();
    for (const x of planR.rows) {
      const d = x.d ?? '';
      for (const k of x.ids ?? []) {
        if (!k) continue;
        const arr = planMap.get(k) ?? [];
        if (d && !arr.includes(d)) arr.push(d);
        planMap.set(k, arr);
      }
    }

    // 派工：dispatch_item.order_no（订单级）→ dispatch_no
    const dspR = await pool.query<{ o: string; no: string }>(
      `select distinct i.order_no o, o2.dispatch_no no
         from dispatch_item i join dispatch_order o2 on o2.id = i.dispatch_order_id
        where i.tenant_id = $1::uuid and coalesce(i.order_no,'') <> ''`,
      [tenantId],
    ).catch(() => ({ rows: [] as Array<{ o: string; no: string }> }));
    const dspMap = new Map<string, string[]>();
    for (const x of dspR.rows) {
      const arr = dspMap.get(x.o) ?? [];
      if (x.no && !arr.includes(x.no)) arr.push(x.no);
      dspMap.set(x.o, arr);
    }

    interface PoolRow {
      id: string; orderNo: string; lineNo: string; moldNo: string; productCode: string; productName: string;
      customerOrderNo: string; customerCode: string; customerName: string; customerShort: string;
      orderedQtyKg: number; shippedQtyKg: number; remainQtyKg: number; remainPieces: number;
      dueDate: string; overdueDays: number; status: string; statusLabel: string;
      planDates: string[]; dispatchNos: string[];
    }
    const STATUS_LABEL: Record<string, string> = {
      WIP: '在制未完', PRODUCED: '已产未发', DISPATCHED: '已派工', PLANNED: '已排期', PENDING: '未进车间',
    };
    const baseDateR = await pool.query<{ d: string | null }>(
      `select max(starts_at::date)::text d from labor_entry where tenant_id = $1::uuid`, [tenantId],
    ).catch(() => ({ rows: [{ d: null }] }));
    const baseDate = baseDateR.rows[0]?.d || new Date().toISOString().slice(0, 10);

    const all: PoolRow[] = r.map((x) => {
      const dh = Number(x.dh ?? 0), sj = Number(x.sj ?? 0), hs = Number(x.hs ?? 0);
      const key = `${x.cp}|${hs}`;
      const planKey = `khdd:${x.wf}#${x.cx}`;
      const planDates = (planMap.get(planKey) ?? []).sort();
      const dispatchNos = dspMap.get(x.wf) ?? [];
      let status = 'PENDING';
      if (openKeys.has(key)) status = 'WIP';
      else if (doneKeys.has(key)) status = 'PRODUCED';
      else if (dispatchNos.length > 0) status = 'DISPATCHED';
      else if (planDates.length > 0) status = 'PLANNED';
      const remain = dh - sj;
      return {
        id: planKey, orderNo: x.wf, lineNo: x.cx, moldNo: x.pmno || '',
        productCode: x.cp, productName: x.wlmc || '',
        customerOrderNo: x.khddbh || '', customerCode: x.khdm || '',
        customerName: x.khqc || x.khjc || x.khdm || '', customerShort: x.khjc || x.khdm || '',
        orderedQtyKg: round2(dh), shippedQtyKg: round2(sj), remainQtyKg: round2(remain),
        remainPieces: hs > 0 && dh > 0 ? Math.round(remain * (hs / dh)) : 0,
        dueDate: x.due || '',
        overdueDays: x.due && x.due < baseDate
          ? Math.floor((new Date(`${baseDate}T00:00:00Z`).getTime() - new Date(`${x.due}T00:00:00Z`).getTime()) / 86400000) : 0,
        status, statusLabel: STATUS_LABEL[status], planDates, dispatchNos,
      };
    });

    // 汇总按全量（不受筛选/分页）
    const byStatus = { wip: 0, produced: 0, dispatched: 0, planned: 0, pending: 0 };
    let remainQty = 0, remainPieces = 0, overdueRows = 0;
    const custSet = new Set<string>(), orderSet = new Set<string>();
    for (const x of all) {
      if (x.status === 'WIP') byStatus.wip++;
      else if (x.status === 'PRODUCED') byStatus.produced++;
      else if (x.status === 'DISPATCHED') byStatus.dispatched++;
      else if (x.status === 'PLANNED') byStatus.planned++;
      else byStatus.pending++;
      remainQty += x.remainQtyKg; remainPieces += x.remainPieces;
      if (x.overdueDays > 0) overdueRows++;
      if (x.customerCode) custSet.add(x.customerCode);
      orderSet.add(x.orderNo);
    }
    const summary = {
      rows: all.length, orders: orderSet.size, customers: custSet.size,
      remainQty: round2(remainQty), remainPieces, byStatus, overdueRows,
      window: { from: '', base: baseDate },
    };

    // 默认选中：第一条「已派工」或「已排期」∈ 行键；都没有退回第一条
    const def = all.find((x) => x.status === 'DISPATCHED' || x.status === 'PLANNED') || all[0] || null;

    const filtered = all.filter((x) => {
      if (oneId && x.id !== oneId) return false;
      if (khdm && x.customerCode !== khdm) return false;
      if (view === 'overdue') { if (x.overdueDays <= 0) return false; }
      else if (view === 'wip' && x.status !== 'WIP') return false;
      else if (view === 'produced' && x.status !== 'PRODUCED') return false;
      else if (view === 'dispatched' && x.status !== 'DISPATCHED') return false;
      else if (view === 'planned' && x.status !== 'PLANNED') return false;
      else if (view === 'pending' && x.status !== 'PENDING') return false;
      if (kw && !`${x.orderNo} ${x.customerOrderNo} ${x.productCode} ${x.productName} ${x.customerName}`.toLowerCase().includes(kw)) return false;
      return true;
    });
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page, pageSize,
      summary,
      defaultSelectedId: def?.id ?? '',
      customers: [...custSet].map((c) => ({ code: c, name: all.find((x) => x.customerCode === c)?.customerName || c })).sort((a, b) => a.name.localeCompare(b.name)),
      note: '只列已确认客户订单里还有未发余量的行；状态按排期、派工、车间在制实况判定，与排期台同一口径。',
    };
  });


  // X07 · 正向需求行（与排期池同口径）：khddml.zt='05' 且 dhsl>0 且 dhsl>sjfhsl，按确认订单正向取
  routes.set('GET production/demand-lines', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(500, Math.max(10, num(query?.pageSize, 50)));
    const kw = (str(query?.keyword) ?? '').trim().toLowerCase();
    const khdm = (str(query?.khdm) ?? '').trim();
    const lineKey = (str(query?.id) ?? '').trim();
    // B113 · 口径 SQL 抽共享模块 demand-shared（与 demand-pool 同一份，防口径漂移）。
    // 注意：共享行含 pmno/hs 超集字段，本接口返回结构保持原样（不吐 pmno/hs）。
    const r = await queryConfirmedDemandLines(pool);
    interface Line {
      id: string; wfddbh: string; cx: string; productCode: string; productName: string;
      customerCode: string; customerName: string; customerOrderNo: string;
      orderedQty: number; shippedQty: number; remainQty: number; dueDate: string; overdue: boolean; confirmState: string;
    }
    const today = new Date().toISOString().slice(0, 10);
    const all: Line[] = r.map((x) => ({
      id: `khdd:${x.wf}#${x.cx}`,
      wfddbh: x.wf, cx: x.cx,
      productCode: x.cp, productName: x.wlmc || '',
      customerCode: x.khdm || '', customerName: x.khqc || x.khjc || x.khdm || '',
      customerOrderNo: x.khddbh || '',
      orderedQty: round2(Number(x.dh ?? 0)), shippedQty: round2(Number(x.sj ?? 0)), remainQty: round2(Number(x.remain ?? 0)),
      dueDate: x.due || '', overdue: !!x.due && x.due < today,
      confirmState: 'zt=05 已确认',
    }));
    const filtered = all.filter((x) =>
      (!khdm || x.customerCode === khdm) &&
      (!lineKey || x.id === lineKey) &&
      (!kw || `${x.wfddbh} ${x.customerOrderNo} ${x.productCode} ${x.productName} ${x.customerName}`.toLowerCase().includes(kw)));
    const start = (page - 1) * pageSize;
    const sumQty = (f: (x: Line) => number) => round2(filtered.reduce((a, x) => a + f(x), 0));
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page, pageSize,
      summary: {
        lines: filtered.length,
        orders: new Set(filtered.map((x) => x.wfddbh)).size,
        customers: new Set(filtered.map((x) => x.customerCode)).size,
        orderedQty: sumQty((x) => x.orderedQty),
        shippedQty: sumQty((x) => x.shippedQty),
        remainQty: sumQty((x) => x.remainQty),
        overdueLines: filtered.filter((x) => x.overdue).length,
      },
      note: '正向需求行：按客户订单确认（已确认订单）取订货大于0、尚未发完的行；一行=一个订单行。',
    };
  });

  routes.set('GET production/demands', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    const orderNo = str(query?.orderNo)?.trim() ?? '';
    // id = `pmno|cpdm`：办理区要按选中行取真实一组（需求量/已派工/可转）
    const oneId = str(query?.id)?.trim() ?? '';
    // all=全部 / pending=未派工 / allocated=已派工 / overdue=交期已过
    const view = ['pending', 'allocated', 'overdue'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;

    const store = storeOf();
    const allocs = await store
      .list<Record<string, unknown>>(KIND_PROD_ALLOCATION, { limit: 5000 })
      .catch(() => [] as Array<{ key: string; doc: unknown }>);
    const allocMap = new Map<string, Array<{ lineCode: string; quantity: number; plannedStart: string; plannedEnd: string }>>();
    for (const a of allocs) {
      const d = a.doc as { demandId?: string; lineCode?: string; quantity?: number; plannedStart?: string; plannedEnd?: string };
      const id = String(d.demandId ?? '');
      if (!id) continue;
      const arr = allocMap.get(id) ?? [];
      arr.push({
        lineCode: String(d.lineCode ?? ''),
        quantity: round2(n(d.quantity)),
        plannedStart: String(d.plannedStart ?? ''),
        plannedEnd: String(d.plannedEnd ?? ''),
      });
      allocMap.set(id, arr);
    }
    // 派工状态由 allocation 决定：把「已派工的需求键」作为数组传给 SQL，让筛选与分页都在库里做，
    // 不再把全部聚合行捞回内存再 filter/slice（原来是 limit 2000 硬编码，超过 2000 组就会静默丢数据）。
    const allocatedKeys = [...allocMap.keys()];

    const base = `
      with d as (
        select coalesce(doc->>'pmno','') pmno,
               coalesce(doc->>'cpdm','') cpdm,
               coalesce(sum(coalesce(nullif(doc->>'dhsl','')::numeric,0)),0) qty,
               max(left(coalesce(doc->>'jhsj',''),10)) due,
               count(*)::int line_cnt,
               -- 实测：khddnr 快照里没有客户编码字段（khdm 19,959 行全空），
               -- 只有客户订单号 khddbh（18,604 行有值 / 16,538 个），所以列名与筛选都用订单号，不假装有客户。
               max(coalesce(doc->>'khddbh','')) order_no,
               count(distinct nullif(doc->>'khddbh',''))::int order_cnt
          from records_data
         where tenant_id=$1 and kind='legacy.full.khddnr'
         group by 1,2
      ), j as (
        select d.*, coalesce(w.doc->>'wlmc','') product_name
          from d
          left join records_data w on w.tenant_id=$1 and w.kind='legacy.full.wlmz'
               and w.doc->>'wlxh' = d.cpdm
      )`;

    const today = new Date().toISOString().slice(0, 10);
    // $1 租户 / $2 关键字 / $3 已派工键数组 / $4 今天 / $5 客户码
    // 注意：view='all' 时 viewCond 为空，若 where 里不引用 $3/$4，Postgres 会报
    // "could not determine data type of parameter $3"（node-pg 会把未引用的占位符一起发）。
    // 所以这里给 $3/$4 各加一条恒真条件，保证任何 view 下两个占位符都有类型可推断。
    const where = `where j.qty > 0
        and ($2::text is null or j.cpdm ilike $2::text or j.pmno ilike $2::text
             or j.product_name ilike $2::text)
        and ($5::text = '' or j.order_no ilike $5::text || '%')
        and ($3::text[] is not null)
        and ($4::text <> '')
        and ($6::text = '' or (j.pmno||'|'||j.cpdm) = $6::text)`;
    const viewCond = view === 'pending'
      ? `and not ((j.pmno||'|'||j.cpdm) = any($3::text[]))`
      : view === 'allocated'
        ? `and (j.pmno||'|'||j.cpdm) = any($3::text[])`
        : view === 'overdue'
          ? `and j.due <> '' and j.due < $4::text`
          : '';
    const params = [tenantId, kw, allocatedKeys, today, orderNo, oneId];

    // 全量口径（不受分页影响）一次聚合：页面上的合计、分组数、逾期、已派工都取这里
    const aggR = await pool.query<Record<string, string>>(
      `select count(*)::text groups,
              coalesce(sum(t.qty),0)::text total_qty,
              count(*) filter (where (t.pmno||'|'||t.cpdm) = any($3::text[]))::text allocated_groups,
              count(*) filter (where not ((t.pmno||'|'||t.cpdm) = any($3::text[])))::text pending_groups,
              count(*) filter (where t.due <> '' and t.due < $4::text)::text overdue_groups,
              coalesce(sum(t.qty) filter (where t.due <> '' and t.due < $4::text),0)::text overdue_qty
         from (${base} select * from j ${where}) t`,
      params,
    );

    // 当前页（SQL limit/offset）
    const rows = await pool.query<Record<string, string>>(
      `${base} select * from j ${where} ${viewCond}
        order by j.due asc nulls last, j.cpdm
        limit $7 offset $8`,
      [...params, pageSize, (page - 1) * pageSize],
    );

    // 当前筛选条件下的总数（页面页数用）
    const cntR = await pool.query<{ c: string }>(
      `select count(*)::text c from (${base} select * from j ${where} ${viewCond}) t`,
      params,
    );

    // 订单号候选：页面给「客户订单号」筛选做提示用（没有客户字段，只有单号）
    const custR = await pool.query<{ code: string; c: string }>(
      `select order_no code, count(*)::text c from (${base} select * from j where j.qty > 0) t
        where order_no <> '' group by 1 order by 2 desc, 1 limit 200`,
      [tenantId],
    );

    const demandIdOf = (r: Record<string, string>): string => `${r.pmno}|${r.cpdm}`;
    const enriched = rows.rows.map((r) => {
      const list = allocMap.get(demandIdOf(r)) ?? [];
      const allocatedQty = round2(list.reduce((s, a) => s + a.quantity, 0));
      const qty = round2(Number(r.qty ?? 0));
      return {
        id: demandIdOf(r),
        productCode: r.cpdm,
        productName: r.product_name || '',
        moldNo: r.pmno,
        quantity: qty,
        unit: 'kg',
        dueDate: r.due || '',
        overdueDays:
          r.due && r.due < today
            ? Math.floor((new Date(`${today}T00:00:00`).getTime() - new Date(`${r.due}T00:00:00`).getTime()) / 86400000)
            : 0,
        orderLineCount: Number(r.line_cnt ?? 0),
        orderNo: r.order_no || '',
        orderCount: Number(r.order_cnt ?? 0),
        allocatedQty,
        allocatedRemain: round2(Math.max(0, qty - allocatedQty)),
        allocationCount: list.length,
        allocations: list,
        status: list.length > 0 ? 'ALLOCATED' : 'PENDING',
      };
    });

    const agg = aggR.rows[0] ?? {};
    const allocatedQtyAll = round2([...allocMap.values()].flat().reduce((s, a) => s + a.quantity, 0));
    const totalQty = round2(Number(agg.total_qty ?? 0));
    const summary = {
      groups: Number(agg.groups ?? 0),
      totalQty,
      allocatedGroups: Number(agg.allocated_groups ?? 0),
      pendingGroups: Number(agg.pending_groups ?? 0),
      overdueGroups: Number(agg.overdue_groups ?? 0),
      overdueQty: round2(Number(agg.overdue_qty ?? 0)),
      allocatedQty: allocatedQtyAll,
      unallocatedQty: round2(Math.max(0, totalQty - allocatedQtyAll)),
    };

    return {
      items: enriched,
      total: Number(cntR.rows[0]?.c ?? 0),
      totalAll: summary.groups,
      page, pageSize,
      summary,
      orderNoSamples: custR.rows.map((x) => ({ code: x.code, count: Number(x.c) })),
      filters: { view, keyword: keyword || null, orderNo: orderNo || null, id: oneId || null },
      // 2026-12-13 用户令：面向业务人员，只讲「现有数据怎样」，不提系统迭代史与表名字段名
      note: '说明：这里把订单行按「排模号 + 产品代码 + 客户订单号」归成需求组，显示的是还没有派下去的数量。'
        + '需求量是这些订单的订货总量，不是剩余未完工量；「已完工数量」这一项没有登记，所以不显示完工率。'
        + '派工只在本系统登记到工序和人，不改动订单本身的订货数量。'
        + '可以按客户订单号查；现有数据里没有客户编码，所以暂时不能按客户维度看。',
    };
  });


  routes.set('POST production/allocations', async (input) => {
    const b = bodyOf(input);
    const demandId = need(str(b.demandId), 'demandId');
    const lineCode = need(str(b.lineCode), 'lineCode');
    const qty = n(b.quantity);
    if (qty <= 0) throw pageFail('INVALID_QTY', 'quantity 必须 > 0', 400);
    // 产线编码必须是真实工序（pubgyxx 91 行）
    const g = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.pubgyxx' and doc->>'gydm'=$2`, [currentTenantId(), lineCode]);
    if (Number(g.rows[0]?.c ?? 0) === 0) {
      throw pageFail('LINE_NOT_FOUND', `产线/工序 ${lineCode} 不在 pubgyxx`, 404);
    }
    const store = storeOf();
    const allocationId = `${demandId}:${lineCode}:${Date.now()}`;
    await store.insert(KIND_PROD_ALLOCATION, allocationId, {
      allocationId, demandId, lineCode,
      plannedStart: str(b.plannedStart) ?? '',
      plannedEnd: str(b.plannedEnd) ?? '',
      quantity: round2(qty),
      operator: str(b.operator) ?? currentTenantId(),
      status: 'PLANNED',
      createdAt: new Date().toISOString(), version: '1',
    });
    return { allocationId, demandId, lineCode, status: 'PLANNED', createdAt: new Date().toISOString() };
  });

  // ── 8) 生产余量（订单计划 - 完工）──────────────────────────
  routes.set('GET production-remainder', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ wfddbh: string; cpdm: string; pmno: string; qty: string; done: string }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh,
              max(coalesce(doc->>'cpdm','')) cpdm, max(coalesce(doc->>'pmno','')) pmno,
              coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text qty,
              coalesce(sum(nullif(doc->>'finishsl','')::numeric),0)::text done
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
          ${kw ? "and (coalesce(doc->>'wfddbh','') ilike $2 or coalesce(doc->>'cpdm','') ilike $2)" : ''}
        group by 1 order by 1 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct btrim(coalesce(doc->>'wfddbh','')))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr'`, [tenantId]);
    const rows = r.rows.map((x) => {
      const planned = round2(Number(x.qty));
      const finished = round2(Number(x.done));
      const remain = round2(planned - finished);
      return {
        productionOrderNo: x.wfddbh,
        productCode: x.cpdm,
        productName: x.pmno,
        plannedQty: planned,
        finishedQty: finished,
        remainderQty: remain,
        unit: 'kg',
        status: remain <= 0 ? 'DONE' : finished > 0 ? 'PARTIAL' : 'NOT_STARTED',
      };
    });
    // 全量口径（不受分页/关键字影响）：页面「老库还有多少待排余量」这类数字必须取这里，
    // 不能拿当前页或某个案例的数字冒充全库。
    const aggR = await pool.query<{
      orders: string; plan: string; done: string; remain: string;
      done_n: string; partial_n: string; not_started_n: string; plan_zero_n: string;
    }>(
      `with g as (
         select btrim(coalesce(doc->>'wfddbh','')) o,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric),0) plan,
                coalesce(sum(nullif(doc->>'finishsl','')::numeric),0) done
           from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
          group by 1)
       select count(*)::text orders,
              coalesce(sum(plan),0)::text plan,
              coalesce(sum(done),0)::text done,
              coalesce(sum(greatest(plan - done, 0)),0)::text remain,
              count(*) filter (where done > 0)::text done_n,
              count(*) filter (where plan - done > 0 and done > 0)::text partial_n,
              count(*) filter (where done <= 0 and plan - done > 0)::text not_started_n,
              count(*) filter (where plan = 0)::text plan_zero_n
         from g`,
      [tenantId],
    );
    const ag = aggR.rows[0] ?? {};
    return {
      rows,
      total: Number(cnt.rows[0]?.c ?? 0),
      page, pageSize,
      summary: {
        orders: Number(ag.orders ?? 0),
        plannedQty: round2(Number(ag.plan ?? 0)),
        finishedQty: round2(Number(ag.done ?? 0)),
        remainderQty: round2(Number(ag.remain ?? 0)),
        done: Number(ag.done_n ?? 0),
        partial: Number(ag.partial_n ?? 0),
        notStarted: Number(ag.not_started_n ?? 0),
        // 计划量为 0 的单：它们「余量≤0」并不是做完了，而是本来就没有计划量
        planZero: Number(ag.plan_zero_n ?? 0),
        unit: 'kg',
        dataNote: '现有数据 khddnr.finishsl（完工数）19,959 行全为空 → 已完量恒为 0、余量等于计划量。'
          + '这是源数据缺列，不是真的没完工；页面不得据此判断生产进度。',
      },
      note: '口径：按现有客户订单行（khddnr.wfddbh）分组，计划量 = Σ dhsl，已完 = Σ finishsl，待排余量 = max(计划−已完, 0)；summary 为全库口径。',
    };
  });

  // ── 9) 生产任务 + 报工 ────────────────────────────────────
  routes.set('GET production/task/page', async (input) => {
    const { query } = asPageInput(input);
    const pageNo = Math.max(1, num(query?.pageNo ?? query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    // 任务 = (产品 pmno, 工序 gydm) 的完工 vs 订单订货
    const r = await pool.query<{ pmno: string; gydm: string; done: string; cnt: string; last: string; bmdm: string }>(
      `select coalesce(doc->>'pmno','') pmno, coalesce(doc->>'gydm','') gydm,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text done,
              count(*)::text cnt, max(coalesce(doc->>'finishDate','')) last,
              -- 2026-12-05：车间原来恒空（后端没给 workshop）→ 完工明细 cataOutputBmdm 100% 有值
              max(coalesce(doc->>'cataOutputBmdm','')) bmdm
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          ${kw ? "and (coalesce(doc->>'pmno','') ilike $2 or coalesce(doc->>'wldm','') ilike $2)" : ''}
        group by 1,2
        order by 5 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (pageNo - 1) * pageSize] : [tenantId, pageSize, (pageNo - 1) * pageSize]);
    const plan = await pool.query<{ pmno: string; qty: string }>(
      `select coalesce(doc->>'pmno','') pmno, coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr' group by 1`, [tenantId]);
    const planMap = new Map(plan.rows.map((x) => [x.pmno, Number(x.qty)]));
    const gy = await pool.query<{ doc: { gydm?: string; gymc?: string } }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`, [tenantId]);
    const gyMap = new Map(gy.rows.map((x) => [String(x.doc.gydm ?? ''), String(x.doc.gymc ?? '')]));
    const bm = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'bmdm','') code, coalesce(doc->>'bmmc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubbmxx'`, [tenantId]);
    const bmMap = new Map(bm.rows.map((x) => [x.code, x.name]));
    const store = storeOf();
    const reports = await store.list<Record<string, unknown>>('productionTaskReport', { limit: 10000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const reportQty = new Map<string, number>();
    for (const rp of reports) {
      const d = rp.doc as { taskId?: string; reportQty?: number };
      if (d.taskId) reportQty.set(d.taskId, (reportQty.get(d.taskId) ?? 0) + n(d.reportQty));
    }
    // total 用独立 count：上面 limit 只取了本页，用 items.length 会把总数报成本页条数（第 10 轮踩过的坑）
    const totalR = await pool.query<{ c: string }>(
      `select count(*)::text c from (
         select 1 from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
           and coalesce(doc->>'pmno','') <> ''
          group by coalesce(doc->>'pmno',''), coalesce(doc->>'gydm','')
       ) t`, [tenantId]);
    const items = r.rows.filter((x) => x.pmno !== '').map((x) => {
      const taskId = `${x.pmno}:${x.gydm}`;
      const planQty = planMap.get(x.pmno) ?? 0;
      const done = round2(Number(x.done));
      const reported = round2(reportQty.get(taskId) ?? 0);
      return {
        taskId,
        taskNo: taskId,
        productCode: x.pmno,
        productName: gyMap.get(x.gydm) ?? x.gydm,
        planQty,
        reportedQty: reported,
        completedQty: done,
        status: planQty > 0 && done >= planQty ? 'DONE' : done > 0 ? 'IN_PROGRESS' : 'PENDING',
        routeCode: x.gydm,
        workshop: x.bmdm ? bmMap.get(x.bmdm) ?? x.bmdm : '',
        recordCount: Number(x.cnt),
        lastReportedAt: x.last,
      };
    });
    return { items, total: Number(totalR.rows[0]?.c ?? 0), pageNo, pageSize };
  });

  routes.set('POST production/task/report', async (input) => {
    const b = bodyOf(input);
    const taskId = need(str(b.taskId), 'taskId');
    const qty = n(b.reportQty);
    if (qty <= 0) throw pageFail('INVALID_QTY', 'reportQty 必须 > 0', 400);
    const [pmno, gydm] = taskId.split(':');
    if (!pmno || !gydm) throw pageFail('INVALID_TASK_ID', `taskId 形状应为 <产品>:<工序>：${taskId}`, 400);
    // 必须存在该 (产品, 工序) 的完工记录，否则任务不存在
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and doc->>'pmno'=$2 and doc->>'gydm'=$3`, [currentTenantId(), pmno, gydm]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('TASK_NOT_FOUND', `任务 ${taskId} 不存在`, 404);
    const store = storeOf();
    const reportId = `${taskId}:${Date.now()}`;
    await store.insert('productionTaskReport', reportId, {
      reportId, taskId, productCode: pmno, processCode: gydm,
      reportQty: round2(qty),
      operator: str(b.operator) ?? currentTenantId(),
      reportAt: str(b.reportAt) ?? new Date().toISOString(),
      remark: str(b.remark) ?? '',
      version: '1',
    });
    const sum = await store.list<Record<string, unknown>>('productionTaskReport', { limit: 10000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const total = sum.filter((s) => String((s.doc as { taskId?: string }).taskId ?? '') === taskId)
      .reduce((acc, s) => acc + n((s.doc as { reportQty?: unknown }).reportQty), 0);
    return { taskId, reportedQty: round2(total), reportId, status: 'REPORTED' };
  });

  // ── 10) 订单走查（评审步骤）────────────────────────────────
  const WALK_STEPS = [
    { code: 'ORDER', title: '订单确认', desc: '核对客户单号、交期、总量' },
    { code: 'TECH', title: '技术评审', desc: '模具/型材/公差可做性' },
    { code: 'PROD', title: '产能确认', desc: '工序负荷与排产可行性' },
    { code: 'DISPATCH', title: '交付确认', desc: '发货批次与运输' },
  ];

  routes.set('GET orders/{}/walkthrough', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const h = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.khddml'
          and (btrim(coalesce(doc->>'wfddbh',''))=$2 or btrim(coalesce(doc->>'khddbh',''))=$2) limit 1`,
      [currentTenantId(), orderNo.trim()]);
    if (!h.rowCount) throw pageFail('NOT_FOUND', `订单 ${orderNo} 不存在`, 404);
    const head = h.rows[0].doc;
    const store = storeOf();
    const visits = await store.list<Record<string, unknown>>(KIND_ORDER_WALKTHROUGH, { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const visitMap = new Map<string, { visitedAt?: string; status?: string }>();
    for (const v of visits) {
      const d = v.doc as { orderNo?: string; stepCode?: string; visitedAt?: string; status?: string };
      if (d.orderNo === orderNo) visitMap.set(String(d.stepCode), d);
    }
    const cust = await customerMap(pool);
    const steps = WALK_STEPS.map((s, i) => {
      const v = visitMap.get(s.code);
      return {
        id: `${orderNo}:${s.code}`,
        orderId: orderNo,
        seq: i + 1,
        title: s.title,
        description: s.desc,
        status: v ? String(v.status ?? 'VISITED') : 'PENDING',
        visitedAt: v?.visitedAt ?? null,
      };
    });
    return {
      orderId: orderNo,
      orderNo: String(head.wfddbh ?? orderNo),
      customerName: cust.get(String(head.khdm ?? '')) ?? '',
      steps,
    };
  });

  routes.set('POST orders/{}/walkthrough/steps/{}/visit', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const stepCode = need(paramsOf(input)['1'], 'stepCode');
    const b = bodyOf(input);
    if (!WALK_STEPS.some((s) => s.code === stepCode)) {
      throw pageFail('UNKNOWN_STEP', `未知步骤 ${stepCode}（支持 ${WALK_STEPS.map((s) => s.code).join('/')}）`, 400);
    }
    const h = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.khddml'
          and (btrim(coalesce(doc->>'wfddbh',''))=$2 or btrim(coalesce(doc->>'khddbh',''))=$2)`,
      [currentTenantId(), orderNo.trim()]);
    if (Number(h.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `订单 ${orderNo} 不存在`, 404);
    const store = storeOf();
    const key = `${orderNo}:${stepCode}`;
    const doc = {
      orderNo, stepCode,
      status: str(b.status) ?? 'VISITED',
      visitedAt: new Date().toISOString(),
      visitedBy: str(b.visitedBy) ?? currentTenantId(),
      note: str(b.note) ?? '',
      version: '1',
    };
    await store.put(KIND_ORDER_WALKTHROUGH, key, doc);
    return { id: key, ...doc };
  });

  // ── 11) 销售交接（d/page/salesHandoff）────────────────────
  routes.set('GET d/page/salesHandoff', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();
    // 交接单 = 有归属销售员与金额的订单（老库 khddml 无销售员字段，用 zdrdm 建单人当 owner）
    const r = await pool.query<{ wfddbh: string; khdm: string; zdrdm: string; amt: string; cnt: string; last: string }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh, coalesce(doc->>'khdm','') khdm,
              coalesce(doc->>'zdrdm','') zdrdm, '0' amt, count(*)::text cnt,
              max(coalesce(doc->>'dhsj','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.khddml'
          ${kw ? "and (coalesce(doc->>'wfddbh','') ilike $2 or coalesce(doc->>'khddbh','') ilike $2)" : ''}
        group by 1,2,3 order by 6 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct btrim(coalesce(doc->>'wfddbh','')))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'`, [tenantId]);
    const cust = await customerMap(pool);
    const store = storeOf();
    const ours = await store.list<Record<string, unknown>>(KIND_SALES_HANDOFF, { limit: 5000 }).catch(() => [] as Array<{ key: string; doc: unknown }>);
    const ourMap = new Map(ours.map((o) => [o.key, o.doc]));
    const items = r.rows.filter((x) => x.wfddbh !== '').map((x) => {
      const o = ourMap.get(x.wfddbh) as { status?: string } | undefined;
      return {
        id: x.wfddbh,
        customerName: cust.get(x.khdm) ?? x.khdm,
        owner: x.zdrdm,
        amount: round2(Number(x.amt)),
        status: o ? String(o.status ?? 'HANDED_OFF') : 'PENDING',
        createdAt: x.last,
      };
    });
    return { items, total: Number(cnt.rows[0]?.c ?? 0), page, pageSize };
  });

  // 让 orders/{}/walkthrough 与已有 legacy-write 的订单状态机不冲突：这里只加两个新路径
  void KIND_ORDER;

  return routes;
}
