/**
 * page-aggregates.page.ts —— 8 个"页面级聚合"端点（前端已写死路径，后端一直空着）
 *
 * 这批端点的特点：前端页面自己拼了 `/api/tnet/page/xxx`，但服务端从来没有 handler，
 * 页面只能显示 mock 或空白。它们不是"新设计"，**每个都能落到真实数据上**：
 *
 *   GET page/warehouseJourney      仓库旅程  ← wlGyStore 7,867（在制结存）+ khddnr 待发
 *   GET page/productionJourney     生产旅程  ← produceFinishDetails 307,199 按订单×工序聚合
 *   GET page/inventory             库存总览  ← wlGyStore 按(物料,部门)聚合
 *   GET page/theoreticalStock      理论库存  ← wlGyStore + clrkdnr 入库量
 *   GET page/orderReceiptFollowup  订单收货跟进 ← khddnr 计划发/实发差额
 *   GET page/material-consumption  物料消耗  ← clckdnr 材料出库 31,814 行
 *   GET page/warehouseTaskRoute    仓库任务路由 ← 入库待办(clrkdml) + 出库待办(clckdml)
 *   GET page/orderTransfer         订单转移  ← khddml 客户变更痕迹（lastEditKhddbhDate 等）
 *
 * ## 三条口径必须先说清（否则前端会误读数字）
 *   ① `wlGyStore.quantity` 是**在制结存**，实测 50.6% 为负（3,977/7,867）——负数=欠料，不是错数据。
 *      所以 finishedStock 允许为负，前端不要当异常。
 *   ② wlGyStore **没有仓库字段**，只有 `bmdm`（部门）与 `gydm`（工序）。
 *      本模块用 `bmdm` 当 warehouseCode，仓库名取 `pubbmxx.bmmc`，并在返回里标
 *      `warehouseSource: 'bmdm'`——不假装有 wlGyStore 里不存在的仓库维度。
 *   ③ 订单待发量按**产品编码**匹配（khddnr.khcpdm 优先、pmno 回退），匹配不上就记 0 并在
 *      `matchNote` 里说明匹配率，绝不把"匹配不上"当成"没有待发"。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { materialInfoMap } from './material-names.js';

export interface AggRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PAGE_AGGREGATES_PAGES: AggRouteDef[] = [
  { path: 'page/warehouseJourney', method: 'GET', kind: 'query' },
  { path: 'page/productionJourney', method: 'GET', kind: 'query' },
  { path: 'page/inventory', method: 'GET', kind: 'query' },
  { path: 'page/theoreticalStock', method: 'GET', kind: 'query' },
  { path: 'page/orderReceiptFollowup', method: 'GET', kind: 'query' },
  { path: 'page/material-consumption', method: 'GET', kind: 'query' },
  { path: 'page/warehouseTaskRoute', method: 'GET', kind: 'query' },
  { path: 'page/orderTransfer', method: 'GET', kind: 'query' },
  { path: 'page/orderTrace', method: 'GET', kind: 'query' },
  { path: 'page/orderLinkAudit', method: 'GET', kind: 'query' },
  { path: 'page/inventoryReceipts', method: 'GET', kind: 'query' },
  { path: 'page/inventoryReceipts/{}/lines', method: 'GET', kind: 'query' },
  { path: 'page/systemOverview', method: 'GET', kind: 'query' },
];

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

/** 路径参数：/page/xxx/{id}/lines 里 {} 段落在 params['0'] */
function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

/** 部门名映射（pubbmxx 26 行，一次查完缓存到本次请求）。 */
async function deptNames(pool: Pool): Promise<Map<string, string>> {
  const r = await pool.query<{ doc: { bmdm?: string; bmmc?: string } }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubbmxx'`,
    [currentTenantId()]);
  return new Map(r.rows.map((x) => [String(x.doc.bmdm ?? ''), String(x.doc.bmmc ?? '')]));
}

/**
 * 订单待发/已发量按**产品型材号 cpdm** 聚合。
 *
 * 为什么是 cpdm：实测 `khddnr.cpdm ∩ wlGyStore.wlxh = 501`（同体系），
 * 而 `khddnr.pmno ∩ wlxh = 0`（pmno 是排模号 0101 这种）、`khcpdm` 是客户产品号（26177A00082-…）也不重叠。
 * 用错字段会得到"待发量恒为 0"，且看不出错——这类静默错误必须靠重叠率实测才能发现。
 */
async function pendingByProduct(pool: Pool): Promise<Map<string, { planned: number; shipped: number; ordered: number }>> {
  const r = await pool.query<{ doc: Record<string, unknown> }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.khddnr'`,
    [currentTenantId()]);
  const map = new Map<string, { planned: number; shipped: number; ordered: number }>();
  for (const row of r.rows) {
    const code = String(row.doc.cpdm ?? '').trim();
    if (!code) continue;
    const cur = map.get(code) ?? { planned: 0, shipped: 0, ordered: 0 };
    cur.planned += n(row.doc.jhfhsl);
    cur.shipped += n(row.doc.sjfhsl);
    cur.ordered += n(row.doc.dhsl);
    map.set(code, cur);
  }
  return map;
}

export function createPageAggregateHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  // ── 1) 仓库旅程：物料 × 部门 的结存 + 订单待发/已发 ──────────
  routes.set('GET page/warehouseJourney', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const wantStatus = str(query?.status);
    const tenantId = currentTenantId();

    // 按 (物料, 部门) 聚合结存
    const agg = await pool.query<{ sku: string; bmdm: string; qty: string; cnt: string; last: string }>(
      `select coalesce(doc->>'wlxh','') sku, coalesce(doc->>'bmdm','') bmdm,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text qty,
              count(*)::text cnt, max(coalesce(doc->>'gydm','')) last
         from records_data
        where tenant_id=$1 and kind='legacy.full.wlGyStore'
          ${kw ? "and (coalesce(doc->>'wlxh','') ilike $2)" : ''}
        group by 1,2
        order by abs(coalesce(sum(nullif(doc->>'quantity','')::numeric),0)) desc`,
      kw ? [tenantId, `%${kw}%`] : [tenantId]);

    // 品名原来恒空 → 按编码查两套主数据（型材 wlmz / 材料 pubclxx）
    const [depts, pending, infoMap] = await Promise.all([
      deptNames(pool),
      pendingByProduct(pool),
      materialInfoMap(pool),
    ]);
    let matched = 0;
    const rows = agg.rows.map((a) => {
      const p = pending.get(a.sku);
      if (p) matched += 1;
      const finished = round2(Number(a.qty));
      const plannedOut = p ? round2(p.planned) : 0;
      const shipped = p ? round2(p.shipped) : 0;
      const pendingOut = round2(Math.max(0, plannedOut - shipped));
      // 状态优先级：有待发且部分已发 → 部分交付；有待发未发 → 待发；库存还有货 → 在库；否则已交付
      const status: 'IN_STOCK' | 'PARTIAL_DELIVERED' | 'DELIVERED' | 'PENDING' =
        pendingOut > 0 && shipped > 0 ? 'PARTIAL_DELIVERED'
          : pendingOut > 0 ? 'PENDING'
            : finished !== 0 ? 'IN_STOCK'
              : plannedOut > 0 ? 'DELIVERED' : 'PENDING';
      return {
        id: `${a.sku}#${a.bmdm}`,
        warehouseCode: a.bmdm,
        warehouseName: depts.get(a.bmdm) ?? a.bmdm,
        sku: a.sku,
        productName: infoMap.get(a.sku)?.name ?? '',
        finishedStock: finished,   // 允许为负：在制结存欠料
        pendingDelivery: pendingOut,
        deliveredQty: shipped,
        unit: 'kg',
        status,
        updatedAt: '',
        processCount: Number(a.cnt),
      };
    }).filter((r) => (wantStatus && wantStatus !== 'ALL' ? r.status === wantStatus : true));

    // 页面自带的两个筛选（关键字 / 欠料）必须在这里对**全量**做，否则前端只能筛当页 200 条。
    // 这两项在 SQL 里无法表达（品名来自主数据映射、欠料是聚合后的符号），但 rows 已是全量，
    // 在内存里过滤不影响分页正确性。
    const q = str(query?.q)?.trim().toLowerCase();
    const negative = str(query?.negative);
    const filtered = rows.filter((r) => {
      if (negative === '1' && !(r.finishedStock < 0)) return false;
      if (negative === '0' && r.finishedStock < 0) return false;
      if (!q) return true;
      return `${r.sku}${r.productName}${r.warehouseName}${r.warehouseCode}`.toLowerCase().includes(q);
    });

    const start = (page - 1) * pageSize;
    // 全量口径（不受分页影响）：前端卡片上的合计必须是全量，不能用已加载的那一页去加
    const totals = filtered.reduce((acc, r) => {
      acc.stockKg += r.finishedStock;
      acc.pendingKg += r.pendingDelivery;
      if (r.finishedStock < 0) acc.negative += 1;
      return acc;
    }, { stockKg: 0, pendingKg: 0, negative: 0 });
    return {
      rows: filtered.slice(start, start + pageSize),
      total: filtered.length, page, pageSize,
      totalAll: rows.length,
      totalStockKg: round2(totals.stockKg),
      totalPendingKg: round2(totals.pendingKg),
      negativeCount: totals.negative,
      warehouseSource: 'bmdm',
      matchNote: `订单待发按产品编码匹配：${matched}/${agg.rows.length} 个结存键能对上订单行，其余记 0`,
    };
  });

  // ── 2) 生产旅程：订单 × 工序 的完成进度 ─────────────────────
  routes.set('GET page/productionJourney', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const wantStatus = str(query?.status);
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();

    // 完工明细按 (排模号 pmno, 工序) 聚合。
    // 不用 wfddbh：实测 produceFinishDetails.wfddbh **0/307,199 全空**（导入后没带订单号），
    // pmno 有 164,819 行，是唯一可用的产品维度。
    const done = await pool.query<{ pmno: string; gydm: string; weight: string; pcs: string; last: string }>(
      `select coalesce(doc->>'pmno','') pmno, coalesce(doc->>'gydm','') gydm,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text weight,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text pcs,
              max(coalesce(doc->>'finishDate','')) last
         from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          ${kw ? "and (coalesce(doc->>'pmno','') ilike $2 or coalesce(doc->>'wldm','') ilike $2)" : ''}
        group by 1,2`,
      kw ? [tenantId, `%${kw}%`] : [tenantId]);

    // 计划量按 pmno 汇总订单订货量
    const plan = await pool.query<{ pmno: string; qty: string }>(
      `select coalesce(doc->>'pmno','') pmno,
              coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr' group by 1`,
      [tenantId]);
    const planMap = new Map(plan.rows.map((x) => [x.pmno, Number(x.qty)]));
    const gy = await pool.query<{ doc: { gydm?: string; gymc?: string } }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`, [tenantId]);
    const gyMap = new Map(gy.rows.map((x) => [String(x.doc.gydm ?? ''), String(x.doc.gymc ?? '')]));

    const items = done.rows.map((d) => {
      const planned = planMap.get(d.pmno.replace(/\s/g, '')) ?? 0;
      const completed = round2(Number(d.weight));
      const progress = planned > 0 ? Math.min(100, Math.round((completed / planned) * 100)) : 0;
      const status: 'pending' | 'in_progress' | 'done' =
        progress >= 100 ? 'done' : progress > 0 ? 'in_progress' : 'pending';
      return {
        id: `${d.pmno}:${d.gydm}`,
        code: d.pmno,
        name: `${d.pmno || '未标产品'} · ${gyMap.get(d.gydm) ?? (d.gydm || '未标工序')}`,
        status,
        progress,
        plannedQty: planned,
        completedQty: completed,
        owner: '',
        updatedAt: d.last,
        processCode: d.gydm,
        outputPcs: Number(d.pcs),
      };
    }).filter((x) => x.code !== '')   // 空 pmno 的完工记录（142,380 行无产品号）不参与按产品聚合
      .filter((x) => (wantStatus && wantStatus !== 'all' ? x.status === wantStatus : true))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const start = (page - 1) * pageSize;
    // 全量分项：页面「在制 X 个 / 已完工 X 个 / 计划量合计 / 报工重量」必须是全库口径，
    // 不能拿当前页 200 条算（643 条只算到 200 条）。
    const stats = items.reduce((acc, x) => {
      if (x.status === 'done') acc.done += 1;
      if (x.status === 'in_progress') acc.running += 1;
      acc.plannedQty += x.plannedQty;
      acc.completedQty += x.completedQty;
      return acc;
    }, { done: 0, running: 0, plannedQty: 0, completedQty: 0 });
    return {
      items: items.slice(start, start + pageSize),
      total: items.length, page, pageSize,
      stats: {
        done: stats.done,
        running: stats.running,
        plannedQty: round2(stats.plannedQty),
        completedQty: round2(stats.completedQty),
      },
      note: '计划量取订单的订货量；完成量取完工明细的重量（千克）；两者单位不同时，进度仅供参考',
    };
  });

  // ── 3) 库存总览（按物料汇总，含工序明细）────────────────────
  routes.set('GET page/inventory', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();
    const r = await pool.query<{ sku: string; qty: string; depts: string; gys: string }>(
      `select coalesce(doc->>'wlxh','') sku,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text qty,
              count(distinct doc->>'bmdm')::text depts,
              count(distinct doc->>'gydm')::text gys
         from records_data
        where tenant_id=$1 and kind='legacy.full.wlGyStore'
          ${kw ? "and coalesce(doc->>'wlxh','') ilike $2" : ''}
        group by 1 order by abs(coalesce(sum(nullif(doc->>'quantity','')::numeric),0)) desc
        limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'wlxh',''))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.wlGyStore' ${kw ? "and coalesce(doc->>'wlxh','') ilike $2" : ''}`,
      kw ? [tenantId, `%${kw}%`] : [tenantId]);
    const items = r.rows.map((x) => ({
      sku: x.sku,
      quantity: round2(Number(x.qty)),
      departmentCount: Number(x.depts),
      processCount: Number(x.gys),
      negative: Number(x.qty) < 0,
    }));
    // 2026-12-08 修（D-52）：原来 negativeRatio 用**当前页**算，pageSize=1 时只要首条不是负的就返回 0，
    // 与 note 里「全库约半数」自相矛盾。改成全库按 SKU 聚合后统计。
    const neg = await pool.query<{ c: string; neg: string }>(
      `select count(*)::text c,
              count(*) filter (where qty < 0)::text neg
         from (
           select coalesce(sum(nullif(doc->>'quantity','')::numeric),0) qty
             from records_data
            where tenant_id=$1 and kind='legacy.full.wlGyStore'
            group by coalesce(doc->>'wlxh','')
         ) t`,
      [tenantId],
    );
    const negTotal = Number(neg.rows[0]?.c ?? 0);
    return {
      items, total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      negativeRatio: negTotal ? Math.round((Number(neg.rows[0]?.neg ?? 0) / negTotal) * 1000) / 1000 : 0,
      negativeSkus: Number(neg.rows[0]?.neg ?? 0),
      note: 'quantity 为在制结存，负数 = 欠料。本比值为按 SKU 聚合后的口径（明细行口径另有约半数，两者不可混用）',
    };
  });

  // ── 4) 理论库存：入库/出库（材料维度）与在制结存（型材维度）分开列 ──
  // 实测：clrkdnr.cldm / clckdnr.cldm 是**内部材料码**（051343 这种），
  //       wlGyStore.wlxh 是**型材号**（XD-01-0319 这种），两者重叠 **0 条** → 无法逐 SKU 对齐。
  // 硬凑成一个 variance 会得到一个全错但看起来像真的数字，所以分两段返回。
  routes.set('GET page/theoreticalStock', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();

    const inR = await pool.query<{ cldm: string; qty: string }>(
      `select coalesce(doc->>'cldm','') cldm, coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.clrkdnr'
          ${kw ? "and coalesce(doc->>'cldm','') ilike $2" : ''}
        group by 1`, kw ? [tenantId, `%${kw}%`] : [tenantId]);
    const outR = await pool.query<{ cldm: string; qty: string }>(
      `select coalesce(doc->>'cldm','') cldm, coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.clckdnr'
          ${kw ? "and coalesce(doc->>'cldm','') ilike $2" : ''}
        group by 1`, kw ? [tenantId, `%${kw}%`] : [tenantId]);
    const balR = await pool.query<{ sku: string; qty: string }>(
      `select coalesce(doc->>'wlxh','') sku, coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.wlGyStore'
          ${kw ? "and coalesce(doc->>'wlxh','') ilike $2" : ''}
        group by 1`, kw ? [tenantId, `%${kw}%`] : [tenantId]);
    // 物料名（入库/出库的 cldm 是 pubclxx.cldm，实测重叠 3,225 / 3,347 个）
    const names = await pool.query<{ cldm: string; clmc: string }>(
      `select doc->>'cldm' cldm, coalesce(doc->>'clmc','') clmc from records_data
        where tenant_id=$1 and kind='legacy.full.pubclxx'`, [tenantId]);
    const nameMap = new Map(names.rows.map((x) => [x.cldm, x.clmc]));
    // 型材名（wlmz 905 行）
    const wl = await pool.query<{ wlxh: string; wlmc: string }>(
      `select doc->>'wlxh' wlxh, coalesce(doc->>'wlmc','') wlmc from records_data
        where tenant_id=$1 and kind='legacy.full.wlmz'`, [tenantId]);
    const wlMap = new Map(wl.rows.map((x) => [x.wlxh, x.wlmc]));

    const inMap = new Map(inR.rows.map((x) => [x.cldm, Number(x.qty)]));
    const outMap = new Map(outR.rows.map((x) => [x.cldm, Number(x.qty)]));
    const materials = [...new Set([...inMap.keys(), ...outMap.keys()])].filter(Boolean).map((cldm) => {
      const inboundQty = round2(inMap.get(cldm) ?? 0);
      const outboundQty = round2(outMap.get(cldm) ?? 0);
      return {
        materialCode: cldm,
        materialName: nameMap.get(cldm) ?? '',
        inboundQty, outboundQty,
        // 材料维度的理论结存 = 入库 - 出库（只按单据算，不含工序流转）
        theoreticalStock: round2(inboundQty - outboundQty),
      };
    }).sort((a, b) => b.inboundQty - a.inboundQty);

    const stockBySku = balR.rows.map((x) => ({
      sku: x.sku,
      skuName: wlMap.get(x.sku) ?? '',
      bookStock: round2(Number(x.qty)),
      negative: Number(x.qty) < 0,
    })).sort((a, b) => Math.abs(b.bookStock) - Math.abs(a.bookStock));

    const start = (page - 1) * pageSize;

    // 订单级：老库只有「已发货」这一项是全的 —— 发货明细 xsfhdnr 有 ddbh（28,209/31,661 行，实测与
    // khddml.wfddbh 100% 对得上，10,109 张单 / 5,545,716 kg）。「已入库」老库没有：完工报工记到
    // 型材号+工序（produceFinishDetails.wfddbh 填充 0/307,199），排产计划的已完工回写
    // （khddcpzpgxb.ywgzl）67,379 行全为 0 —— 所以订单级「已入库/理论结存/实际占用/差异」
    // 无源，一律返回 null，前端显示 —，绝不拿「订单总重量-已发货」冒充理论库存。
    const orderR = await pool.query<{
      order_no: string; customer_order_no: string; khdm: string; customer_name: string;
      product_names: string; shipped_kg: string; ship_docs: string; plan_kg: string;
    }>(
      `with sh as (
         select btrim(doc->>'ddbh') ddbh,
                coalesce(sum(nullif(doc->>'fhsl','')::numeric),0)::text kg,
                count(distinct coalesce(doc->>'xsfhdh',''))::text docs
           from records_data
          where tenant_id=$1 and kind='legacy.full.xsfhdnr'
            and coalesce(btrim(doc->>'ddbh'),'') <> ''
          group by 1),
       o as (
         select btrim(doc->>'wfddbh') wfddbh,
                max(coalesce(doc->>'khddbh','')) khddbh,
                max(coalesce(doc->>'khdm','')) khdm,
                coalesce(sum(nullif(doc->>'dhzzl','')::numeric),0)::text plan_kg
           from records_data
          where tenant_id=$1 and kind='legacy.full.khddml'
          group by 1),
       k as (
         select doc->>'khdm' khdm,
                coalesce(max(doc->>'khjc'), max(doc->>'khqc'), '') khmc
           from records_data
          where tenant_id=$1 and kind='legacy.full.pubkhxx'
          group by 1),
       n as (
         select btrim(doc->>'wfddbh') wfddbh,
                string_agg(distinct coalesce(doc->>'khcpmc',''), ' / ') names
           from records_data
          where tenant_id=$1 and kind='legacy.full.khddnr'
          group by 1)
       select sh.ddbh order_no,
              coalesce(o.khddbh,'') customer_order_no,
              coalesce(o.khdm,'') khdm,
              coalesce(k.khmc,'') customer_name,
              coalesce(n.names,'') product_names,
              sh.kg shipped_kg, sh.docs ship_docs,
              coalesce(o.plan_kg,'0') plan_kg
         from sh
         left join o on o.wfddbh = sh.ddbh
         left join k on k.khdm = o.khdm
         left join n on n.wfddbh = sh.ddbh
        where ($2 = '' or sh.ddbh ilike '%' || $2 || '%'
               or coalesce(k.khmc,'') ilike '%' || $2 || '%'
               or coalesce(n.names,'') ilike '%' || $2 || '%')
        order by nullif(sh.kg,'')::numeric desc
        limit 500`, [tenantId, kw ?? '']);
    // 全量口径（不受上面 limit 500 影响）：订单数 + 已发货合计
    const orderTot = await pool.query<{ orders: string; kg: string }>(
      `select count(distinct btrim(doc->>'ddbh'))::text orders,
              coalesce(sum(nullif(doc->>'fhsl','')::numeric),0)::text kg
         from records_data
        where tenant_id=$1 and kind='legacy.full.xsfhdnr'
          and coalesce(btrim(doc->>'ddbh'),'') <> ''`, [tenantId]);

    const orders = orderR.rows.map((r) => ({
      orderNo: r.order_no,
      customerOrderNo: r.customer_order_no,
      customerCode: r.khdm,
      customerName: r.customer_name,
      productName: r.product_names,
      shippedKg: round2(Number(r.shipped_kg)),
      shipDocs: Number(r.ship_docs),
      orderWeightKg: round2(Number(r.plan_kg)),
      madeKg: null as number | null,
      theoryKg: null as number | null,
      actualKg: null as number | null,
      diffKg: null as number | null,
    }));

    return {
      materials: materials.slice(start, start + pageSize),
      totalMaterials: materials.length,
      stockBySku: stockBySku.slice(start, start + pageSize),
      totalSkus: stockBySku.length,
      orders,
      totalOrders: Number(orderTot.rows[0]?.orders ?? 0),
      totalShippedKg: round2(Number(orderTot.rows[0]?.kg ?? 0)),
      listedOrders: orders.length,
      page, pageSize,
      alignmentNote: 'clrkdnr/clckdnr.cldm 是内部材料码、wlGyStore.wlxh 是型材号，实测重叠 0 条，无法逐项对齐；两段各自独立',
      orderNote: '订单级只有「已发货」有源（xsfhdnr.ddbh → khddml.wfddbh，10,109 张单）。「已入库」现有数据不记到订单'
        + '（produceFinishDetails.wfddbh 填充 0/307,199、khddcpzpgxb.ywgzl 全为 0），故 madeKg/theoryKg/'
        + 'actualKg/diffKg 一律 null，不用「订单总重量-已发货」冒充理论库存。',
    };
  });

  // ── 5) 订单收货跟进（订单→待发→已发）────────────────────────
  routes.set('GET page/orderReceiptFollowup', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();
    const r = await pool.query<{
      wfddbh: string; khdm: string; ordered: string; planned: string; shipped: string; finished: string; last: string;
    }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh,
              '' khdm,
              coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text ordered,
              coalesce(sum(nullif(doc->>'jhfhsl','')::numeric),0)::text planned,
              coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)::text shipped,
              coalesce(sum(nullif(doc->>'finishsl','')::numeric),0)::text finished,
              max(coalesce(doc->>'jhsj','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
          ${kw ? "and (coalesce(doc->>'wfddbh','') ilike $2 or coalesce(doc->>'khcpdm','') ilike $2)" : ''}
        group by 1 order by max(coalesce(doc->>'jhsj','')) desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct btrim(coalesce(doc->>'wfddbh','')))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr'`, [tenantId]);
    // 客户在订单头（khddnr 无 khdm 列），按 wfddbh 批量取
    const cust = await pool.query<{ wfddbh: string; khdm: string }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh, coalesce(doc->>'khdm','') khdm
         from records_data where tenant_id=$1 and kind='legacy.full.khddml'`, [tenantId]);
    const custMap = new Map(cust.rows.map((c) => [c.wfddbh, c.khdm]));
    const items = r.rows.map((x) => {
      const ordered = round2(Number(x.ordered));
      const shipped = round2(Number(x.shipped));
      const remain = round2(Math.max(0, ordered - shipped));
      return {
        orderNo: x.wfddbh,
        customerCode: custMap.get(x.wfddbh) ?? '',
        orderedQty: ordered,
        plannedShipQty: round2(Number(x.planned)),
        shippedQty: shipped,
        finishedQty: round2(Number(x.finished)),
        remainQty: remain,
        // 收货完成率（按订货量算，不按计划量——计划量本身可能漏填）
        receiptRate: ordered > 0 ? Math.round((shipped / ordered) * 100) : 0,
        dueOn: x.last,
        status: remain === 0 ? 'COMPLETED' : shipped > 0 ? 'PARTIAL' : 'WAITING',
      };
    });
    return { items, total: Number(cnt.rows[0]?.c ?? 0), page, pageSize };
  });

  // ── 6) 物料消耗（材料出库 31,814 行）─────────────────────────
  routes.set('GET page/material-consumption', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();
    const r = await pool.query<{ cldm: string; qty: string; cnt: string; depts: string; last: string }>(
      `select coalesce(doc->>'cldm','') cldm,
              coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty,
              count(*)::text cnt, count(distinct doc->>'ckbmdm')::text depts,
              max(coalesce(doc->>'lysj','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.clckdnr'
          ${kw ? "and coalesce(doc->>'cldm','') ilike $2" : ''}
        group by 1 order by 2 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    // 2026-12-05：物料名称原来恒空（clckdnr 只有 cldm 代码）→ 按编码查两套主数据（材料 pubclxx / 型材 wlmz）
    const infoMap = await materialInfoMap(pool);
    // 消耗金额：出库明细没有金额，按「该物料最近一次有效采购价」折算（口径 A，见《数值口径待决清单》）。
    // 取最近 = 按制单日期 zdrq 倒序（空值的排最后），再退 lastMakeDate；没有采购价的物料 amount 返回 null，页面显示「来源缺失」。
    const priceR = await pool.query<{ cldm: string; price: string }>(
      `select cldm, price from (
         select coalesce(doc->>'cldm','') cldm,
                coalesce(nullif(doc->>'cgxj','')::numeric, 0) price,
                row_number() over (
                  partition by coalesce(doc->>'cldm','')
                  order by coalesce(nullif(doc->>'zdrq',''), nullif(doc->>'lastMakeDate',''), '') desc
                ) rn
           from records_data
          where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
            and coalesce(nullif(doc->>'cgxj','')::numeric, 0) > 0
       ) t where rn = 1`, [tenantId]);
    const priceMap = new Map(priceR.rows.map((x) => [x.cldm, Number(x.price)]));
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'cldm',''))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.clckdnr'`, [tenantId]);
    return {
      items: r.rows.map((x) => ({
        materialCode: x.cldm,
        materialName: infoMap.get(x.cldm)?.name ?? '',
        consumedQty: round2(Number(x.qty)),
        // 单价来源写进每条，页面口径段用得到；没有价就是 null，不用 0 充
        consumedAmount: priceMap.has(x.cldm) ? round2(Number(x.qty) * priceMap.get(x.cldm)!) : null,
        ticketCount: Number(x.cnt),
        departmentCount: Number(x.depts),
        lastConsumedAt: x.last,
      })),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      source: 'legacy.full.clckdnr',
    };
  });

  // ── 7) 仓库任务路由：入库/出库待办（按状态未完成）───────────
  routes.set('GET page/warehouseTaskRoute', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    // domain：入库待办(inbound) / 出库待办(outbound) / 全部(all)。
    // 2026-12-03 修：原实现不读 domain，且把「各取 pageSize 条再拼起来」用内存切片分页，
    // 导致第 2 页之后数据错位、总数 13,092 却永远翻不到。改为 SQL 层 union + offset/limit。
    const rawDomain = str(query?.domain);
    const domain = rawDomain === 'inbound' || rawDomain === 'outbound' ? rawDomain : 'all';
    const tenantId = currentTenantId();

    const inb = `
      select 'IN:' || btrim(coalesce(doc->>'rkdh','')) as id,
             'inbound'::text as task_type,
             btrim(coalesce(doc->>'rkdh','')) as document_no,
             coalesce(doc->>'gysdm','') as party_code,
             ''::text as department_code,
             round(coalesce(nullif(doc->>'je',''),'0')::numeric, 2) as amount,
             coalesce(doc->>'rksj','') as occurred_on,
             coalesce(doc->>'jzzt','') as status_raw,
             coalesce(doc->>'rkdzt','') as storage_raw,
             coalesce(doc->>'rkly','') as source_raw,
             null::int as line_count
        from records_data
       where tenant_id = $1 and kind = 'legacy.full.clrkdml'`;
    const outb = `
      select 'OUT:' || btrim(coalesce(doc->>'ckdh','')) || '#' || coalesce(doc->>'ckbmdm','') as id,
             'outbound'::text as task_type,
             btrim(coalesce(doc->>'ckdh','')) as document_no,
             ''::text as party_code,
             coalesce(doc->>'ckbmdm','') as department_code,
             0::numeric as amount,
             max(coalesce(doc->>'lysj','')) as occurred_on,
             coalesce(doc->>'cklx','') as status_raw,
             ''::text as storage_raw,
             ''::text as source_raw,
             count(*)::int as line_count
        from records_data
       where tenant_id = $1 and kind = 'legacy.full.clckdnr'
       group by 1, 2, 3, 5, 8, 9, 10`;

    const union = domain === 'inbound' ? inb : domain === 'outbound' ? outb : `${inb} union all ${outb}`;
    const rows = await pool.query<{
      id: string; task_type: string; document_no: string; party_code: string; department_code: string;
      amount: string; occurred_on: string; status_raw: string; storage_raw: string; source_raw: string;
      line_count: number | null;
    }>(
      `select * from (${union}) t
        order by t.occurred_on desc nulls last, t.document_no desc
        offset $2 limit $3`,
      [tenantId, (page - 1) * pageSize, pageSize],
    );

    const totalR = await pool.query<{ c: string }>(
      `select (
         (case when $2 in ('all','inbound') then
            (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.clrkdml') else 0 end)
       + (case when $2 in ('all','outbound') then
            (select count(distinct (coalesce(doc->>'ckdh','') || '#' || coalesce(doc->>'ckbmdm','')))
               from records_data where tenant_id=$1 and kind='legacy.full.clckdnr') else 0 end)
       )::text c`,
      [tenantId, domain],
    );

    // 全量分项口径：页面卡片写「入库待办 N 张 / 出库待办 N 张」必须是全库数，
    // 不能拿当前页 200 条过滤出来数（2026-12-10 修：13,092 条只数到 200）。
    const statR = await pool.query<{ inbound: string; outbound: string }>(
      `select (select count(*) from records_data
                where tenant_id=$1 and kind='legacy.full.clrkdml')::text inbound,
              (select count(distinct (coalesce(doc->>'ckdh','') || '#' || coalesce(doc->>'ckbmdm','')))
                 from records_data
                where tenant_id=$1 and kind='legacy.full.clckdnr')::text outbound`,
      [tenantId],
    );
    const stats = {
      inbound: Number(statR.rows[0]?.inbound ?? 0),
      outbound: Number(statR.rows[0]?.outbound ?? 0),
    };

    return {
      items: rows.rows.map((x) => ({
        id: x.id,
        taskType: x.task_type,
        documentNo: x.document_no,
        partyCode: x.party_code,
        departmentCode: x.department_code,
        amount: round2(Number(x.amount)),
        occurredOn: x.occurred_on,
        // jzzt/rkdzt/rkly 值域无字典 → 原样透出；cklx 有字典但页面按原值展示
        statusRaw: x.status_raw,
        storageRaw: x.storage_raw,
        sourceRaw: x.source_raw,
        ...(x.line_count === null ? {} : { lineCount: x.line_count }),
        done: false,
      })),
      domain,
      stats,
      total: Number(totalR.rows[0]?.c ?? 0),
      page,
      pageSize,
      note: '老单无"完成"标志字段（jzzt/rkdzt 值域无字典），done 恒 false；请以单据状态原值判断',
    };
  });

  // ── 8) 订单转移（客户/单号变更痕迹）─────────────────────────
  routes.set('GET page/orderTransfer', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();
    // 老表里有 lastEditKhddbhDate / relationAdvanceWfddbh → 改过单号或有关联单的订单才是"转移"候选
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'
          and (coalesce(doc->>'lastEditKhddbhDate','') <> '' or coalesce(doc->>'relationAdvanceWfddbh','') <> '')
          ${kw ? "and (coalesce(doc->>'wfddbh','') ilike $2 or coalesce(doc->>'khddbh','') ilike $2)" : ''}
        order by coalesce(doc->>'lastEditKhddbhDate','') desc
        limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'
          and (coalesce(doc->>'lastEditKhddbhDate','') <> '' or coalesce(doc->>'relationAdvanceWfddbh','') <> '')`,
      [tenantId]);
    const total = Number(cnt.rows[0]?.c ?? 0);
    return {
      items: r.rows.map((x) => ({
        orderNo: String(x.doc.wfddbh ?? ''),
        customerOrderNo: String(x.doc.khddbh ?? ''),
        customerCode: String(x.doc.khdm ?? ''),
        lastEditedAt: String(x.doc.lastEditKhddbhDate ?? ''),
        relatedAdvanceOrderNo: String(x.doc.relationAdvanceWfddbh ?? ''),
        transferred: String(x.doc.relationAdvanceWfddbh ?? '') !== '',
      })),
      total, page, pageSize,
      note: '现有系统无独立"订单转移"表；本页按 khddml 的 lastEditKhddbhDate / relationAdvanceWfddbh 两个真实痕迹判定',
    };
  });

  // ── 9) 订单主线穿透（订单 → 订单行 → 生产工单 → 发货 → 结算）──────
  routes.set('GET page/orderTrace', async (input) => {
    const { query } = asPageInput(input);
    const orderNo = str(query?.orderNo)?.trim();
    // 2026-12-04 修正：原为 `return pageFail(...)`——返回 Error 对象而不是抛，
    // server 对 page: 路由的返回值一律记 200，于是前端拿到 200 + {code,status,name}，
    // 当成正常数据取 data.lines.count → TypeError。错误必须 throw，才能被 catch 转成 400。
    if (!orderNo) throw pageFail('MISSING_ORDER_NO', 'orderNo 必填');
    const tenantId = currentTenantId();

    const head = await pool.query<{
      id: string; order_no: string; ordered_on: string | null; due_on: string | null;
      status: string; customer_code: string | null; customer_name: string | null;
    }>(
      `select s.id::text id, s.order_no, s.ordered_on::text, s.due_on::text, s.status::text,
              b.code customer_code, b.name customer_name
         from sales_order s
         left join business_partner b on b.tenant_id=s.tenant_id and b.id=s.customer_id
        where s.tenant_id=$1 and s.order_no=$2
        limit 1`, [tenantId, orderNo]);
    if (!head.rows.length) throw pageFail('ORDER_NOT_FOUND', `订单 ${orderNo} 不存在`);
    const order = head.rows[0];

    const lineAgg = await pool.query<{ lines: string; qty: string; priced: string }>(
      `select count(*)::text lines,
              coalesce(sum(l.ordered_qty),0)::text qty,
              count(*) filter (where l.unit_price is not null)::text priced
         from sales_order_line l where l.tenant_id=$1 and l.order_id=$2`,
      [tenantId, order.id]);

    // 生产工单：老系统工单号与订单号同号（实测 8,198 行可对上）
    const prod = await pool.query<{ orders: string; ops: string; planned: string }>(
      `select count(distinct p.id)::text orders,
              (select count(*)::text from work_operation w
                 join production_order p2 on p2.tenant_id=w.tenant_id and p2.id=w.production_order_id
                where p2.tenant_id=$1 and p2.order_no=$2) ops,
              coalesce(sum(p.planned_qty),0)::text planned
         from production_order p where p.tenant_id=$1 and p.order_no=$2`,
      [tenantId, orderNo]);

    // 发货：订单行 → 发货明细 → 发货单
    const dlv = await pool.query<{ deliveries: string; lines: string; kg: string }>(
      `select count(distinct d.id)::text deliveries, count(*)::text lines,
              coalesce(sum(dl.weight_kg),0)::text kg
         from delivery_line dl
         join delivery d on d.tenant_id=dl.tenant_id and d.id=dl.delivery_id
         join sales_order_line l on l.tenant_id=dl.tenant_id and l.id=dl.sales_order_line_id
        where dl.tenant_id=$1 and l.order_id=$2`,
      [tenantId, order.id]);

    // 结算：新实体 trade_settlement 目前 0 行，明确回报 0，不假装有
    const settle = await pool.query<{ n: string }>(
      `select count(*)::text n from trade_settlement where tenant_id=$1 and order_no=$2`, [tenantId, orderNo],
    ).catch(() => ({ rows: [{ n: '0' }] }));

    return {
      orderNo,
      order: {
        orderNo: order.order_no,
        orderedOn: order.ordered_on ?? '',
        dueOn: order.due_on ?? '',
        status: order.status,
        customerCode: order.customer_code ?? '',
        customerName: order.customer_name ?? '',
        customerMissing: (order.customer_code ?? '').startsWith('LEGACY'),
      },
      lines: { count: Number(lineAgg.rows[0]?.lines ?? 0), qty: Number(lineAgg.rows[0]?.qty ?? 0), priced: Number(lineAgg.rows[0]?.priced ?? 0) },
      production: { orders: Number(prod.rows[0]?.orders ?? 0), operations: Number(prod.rows[0]?.ops ?? 0), plannedQty: Number(prod.rows[0]?.planned ?? 0) },
      delivery: { deliveries: Number(dlv.rows[0]?.deliveries ?? 0), lines: Number(dlv.rows[0]?.lines ?? 0), weightKg: Number(dlv.rows[0]?.kg ?? 0) },
      settlement: { count: Number(settle.rows[0]?.n ?? 0) },
      notes: [
        '生产工单按工单号与销售订单同号关联（实测 8,198 条可对上）；对不上的订单表示未下推生产。',
        '发货明细回指到对应的订单行；来源单据上没有订单号的发货（9,699 行）不计入。',
        '结算：本系统里的结算记录目前是 0 笔，现有结算数据还没有承接过来，此处如实返回 0。',
      ],
    };
  });

  /**
   * 订单链路审计（批量）：把「有订单行」的订单按 未启动 / 在产未发 / 已发货 三段分开。
   *
   * 口径要点（2026-12-04 实测踩过）：
   *   ① 不能用「无生产工单」直接判断点。11,150 张有行订单里 2,664 张没有同号工单却已经发货
   *      （库存直接发货 / 委外直发这类合法路径：发货走 delivery_line.sales_order_line_id 回指订单行，
   *       而工单只按 order_no 同号关联）。真断点 = 既无工单又无发货，实测 290 张。
   *   ② sales_order 31,734 行里只有 11,150 行有订单行，其余是空单；只统计有行的，否则断点率虚高到 74%。
   *   ③ sales_order.status 迁移后全是 draft（老库 zt 未映射），不拿它做状态判断，只按事实链路分段。
   */
  routes.set('GET page/orderLinkAudit', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    const segment = ['not-started', 'in-production', 'shipped'].includes(String(query?.segment ?? ''))
      ? String(query?.segment)
      : 'all';
    const tenantId = currentTenantId();

    const base = `
      with ol as (
        select o.id, o.order_no, o.ordered_on::text ordered_on, o.due_on::text due_on,
               coalesce(o.customer_order_no,'') customer_order_no, o.customer_id,
               sum(l.ordered_qty)::text qty, count(*)::text line_cnt
          from sales_order o
          join sales_order_line l on l.tenant_id=o.tenant_id and l.order_id=o.id
         where o.tenant_id=$1
         group by 1,2,3,4,5,6
      ), prod as (
        select order_no, count(*)::text n, sum(planned_qty)::text planned
          from production_order where tenant_id=$1 group by 1
      ), ship as (
        select l.order_id, sum(dl.quantity)::text qty,
               sum(coalesce(dl.weight_kg,0))::text kg,
               count(distinct dl.delivery_id)::text deliveries
          from delivery_line dl
          join sales_order_line l on l.tenant_id=dl.tenant_id and l.id=dl.sales_order_line_id
         where dl.tenant_id=$1
         group by 1
      ), legacy as (
        -- 交期必须取现有数据：sales_order.due_on 迁移时被整批写成迁移日（实测 11,148/11,150 同一天），不可用
        select btrim(coalesce(doc->>'wfddbh','')) no,
               coalesce(doc->>'khddbh','') legacy_cust_no,
               coalesce(doc->>'dhsj','') legacy_ordered,
               coalesce(doc->>'jhsj','') legacy_due
          from records_data where tenant_id=$1 and kind='legacy.full.khddml'
      ), audit as (
        select ol.id order_id, ol.order_no, ol.ordered_on, ol.due_on, ol.customer_order_no,
               ol.customer_id,
               coalesce(nullif(lg.legacy_ordered,''), ol.ordered_on) eff_ordered,
               coalesce(nullif(lg.legacy_due,''), ol.due_on) eff_due,
               coalesce(nullif(lg.legacy_cust_no,''), ol.customer_order_no) eff_cust_no,
               ol.qty::numeric qty, ol.line_cnt::int line_cnt,
               coalesce(p.n,'0')::int prod_orders,
               coalesce(p.planned,'0')::numeric planned_qty,
               coalesce(s.deliveries,'0')::int deliveries,
               coalesce(s.kg,'0')::numeric shipped_kg,
               case
                 when s.qty is null and p.n is null then 'not-started'
                 when s.qty is null then 'in-production'
                 else 'shipped'
               end seg
          from ol
          left join prod p on p.order_no=ol.order_no
          left join ship s on s.order_id=ol.id
          left join legacy lg on lg.no=ol.order_no
      )`;

    const summaryR = await pool.query<{ seg: string; c: string }>(
      `${base} select seg, count(*)::text c from audit group by 1`, [tenantId]);
    const segCount = new Map(summaryR.rows.map((r) => [r.seg, Number(r.c)]));
    // P10/F33：口径说明用的延伸计数（页面「为什么这么算」原来誊写死 20,584 / 2,664 / 11,149 等）。
    const extraR = await pool.query<Record<string, string>>(
      `select
         (select count(*)::text from sales_order where tenant_id=$1)::text so_total,
         (select count(*)::text from sales_order so where so.tenant_id=$1
            and not exists (select 1 from sales_order_line l where l.tenant_id=$1
                             and l.order_id=so.id))::text so_empty,
         (select count(*)::text from sales_order so where so.tenant_id=$1
            and exists (select 1 from sales_order_line l where l.tenant_id=$1
                          and l.order_id=so.id))::text so_with_lines,
         (select count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.khddml')::text legacy_orders`,
      [tenantId],
    );
    const ex = extraR.rows[0] ?? {};
    const summary = {
      total: [...segCount.values()].reduce((a, b) => a + b, 0),
      notStarted: segCount.get('not-started') ?? 0,
      inProduction: segCount.get('in-production') ?? 0,
      shipped: segCount.get('shipped') ?? 0,
      // 说明区现算用（P10/F33）
      soTotal: Number(ex.so_total ?? 0),
      soEmpty: Number(ex.so_empty ?? 0),
      soWithLines: Number(ex.so_with_lines ?? 0),
      legacyOrders: Number(ex.legacy_orders ?? 0),
    };

    const kw = keyword ? `%${keyword}%` : null;
    const rows = await pool.query<Record<string, string>>(
      `${base}
       select a.order_no, a.eff_ordered, a.eff_due, a.eff_cust_no, a.seg,
              a.line_cnt, a.qty, a.planned_qty, a.prod_orders, a.deliveries, a.shipped_kg,
              coalesce(b.code,'') customer_code, coalesce(b.name,'') customer_name
         from audit a
         left join business_partner b on b.tenant_id=$1 and b.id=a.customer_id
        where ($2::text = 'all' or a.seg = $2::text)
          and ($3::text is null or a.order_no ilike $3::text or a.eff_cust_no ilike $3::text)
        order by case a.seg when 'not-started' then 0 when 'in-production' then 1 else 2 end,
                 a.eff_due asc nulls last, a.order_no
        limit $4 offset $5`,
      [tenantId, segment, kw, pageSize, (page - 1) * pageSize],
    );
    const totalR = await pool.query<{ c: string }>(
      `${base} select count(*)::text c from audit a
        where ($2::text = 'all' or a.seg = $2::text)
          and ($3::text is null or a.order_no ilike $3::text or a.eff_cust_no ilike $3::text)`,
      [tenantId, segment, kw]);

    return {
      items: rows.rows.map((r) => ({
        orderNo: r.order_no,
        customerCode: r.customer_code,
        customerName: r.customer_name,
        customerOrderNo: r.eff_cust_no ?? '',
        orderedOn: (r.eff_ordered ?? '').slice(0, 10),
        dueOn: (r.eff_due ?? '').slice(0, 10),
        segment: r.seg,
        lineCount: Number(r.line_cnt ?? 0),
        orderedQty: round2(Number(r.qty ?? 0)),
        plannedQty: round2(Number(r.planned_qty ?? 0)),
        productionOrders: Number(r.prod_orders ?? 0),
        deliveries: Number(r.deliveries ?? 0),
        shippedKg: round2(Number(r.shipped_kg ?? 0)),
      })),
      summary, total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      filters: { segment, keyword: keyword || null },
      note: '未启动=既无生产工单也无发货；在产未发=有工单未发货；已发货=有发货明细。'
        + '“无工单但已发货”是库存/委外直发的合法路径，不算断点；销售订单的状态目前全部是「草稿」，不参与判断。'
        + '日期取客户订单的交期——销售订单上的交期在导入时被整批写成同一天，不可用。',
    };
  });

  // ── 10) 系统数据概览（首页顶部数字条）────────────────────────
  /**
   * 材料入库台账（库存链的入库端）
   *
   * 为什么需要它：库存链另一半（出库）已由「现场领料与材料出库」承接（clckdnr 31,814 行走
   * clckdml 8,482 张单），入库这一半（clrkdml 4,610 / clrkdnr 9,808）此前没有任何页面。
   * 而规范化表的 inventory_txn 是空壳：8,483 条全 txn_kind='receipt'、status='draft'，
   * business_date 全是迁移日 2026-12-03，明细表只有 1 行 —— 拿它做台账等于做假表。
   *
   * 数据质量（2026-12-04 实测，明显好于采购侧）：
   *   · 4,610 单 / 9,808 行 / 金额 1.9842 亿 / 192 个供应商 / 4 张退货
   *   · 行单价为 0 的 **0 行**（采购侧是 38.6%）
   *   · 单头 je 与行 je、行「数量×单价」三者分别 1.9840 / 1.9844 / 1.9848 亿，差异 <0.04%，
   *     说明金额口径一致，可以直接用单头金额。
   *   · 日期是真实的 2024-09-02 ~ 2026-11-26，不是迁移日。
   */
  routes.set('GET page/inventoryReceipts', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    const view = ['return', 'multiple', 'no-amount'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;

    const base = `
      with head as (
        select btrim(coalesce(doc->>'rkdh','')) no,
               left(coalesce(doc->>'rksj',''),10) in_date,
               coalesce(doc->>'gysdm','') supplier_code,
               coalesce(doc->>'dfck','') warehouse,
               coalesce(doc->>'jsr','') handler,
               coalesce(doc->>'zdr','') created_by,
               coalesce(doc->>'rkdzt','') status_raw,
               coalesce(doc->>'djlx','') doc_type,
               coalesce(doc->>'rkly','') source_raw,
               coalesce(nullif(doc->>'returnFlag','')::int,0) is_return,
               coalesce(nullif(doc->>'je','')::numeric,0) amount
          from records_data where tenant_id=$1 and kind='legacy.full.clrkdml'
      ), agg as (
        select btrim(coalesce(doc->>'rkdh','')) no,
               count(*)::int line_cnt,
               coalesce(sum(coalesce(nullif(doc->>'sl','')::numeric,0)),0) qty
          from records_data where tenant_id=$1 and kind='legacy.full.clrkdnr'
         group by 1
      ), j as (
        select h.*, coalesce(a.line_cnt,0) line_cnt, coalesce(a.qty,0) qty,
               coalesce(b.doc->>'khjc', b.doc->>'khqc', '') supplier_name
          from head h
          left join agg a on a.no = h.no
          left join records_data b on b.tenant_id=$1 and b.kind='legacy.full.pubkhxx'
               and coalesce(b.doc->>'khdm','') = h.supplier_code
      )`;

    const where = `where ($2::text is null or j.no ilike $2::text or j.supplier_name ilike $2::text
                      or j.supplier_code ilike $2::text)
        and ( $3::text = 'all'
           or ($3::text = 'return'    and j.is_return = 1)
           or ($3::text = 'multiple'  and j.line_cnt > 1)
           or ($3::text = 'no-amount' and j.amount = 0) )`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select * from j ${where} order by j.in_date desc nulls last, j.no desc limit $4 offset $5`,
      [tenantId, kw, view, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `${base} select count(*)::text c from j ${where}`, [tenantId, kw, view]);
    const sumR = await pool.query<{ orders: string; amount: string; suppliers: string; returned: string }>(
      `select count(*)::text orders,
              coalesce(sum(coalesce(nullif(doc->>'je','')::numeric,0)),0)::text amount,
              count(distinct coalesce(doc->>'gysdm',''))::text suppliers,
              count(*) filter (where coalesce(doc->>'returnFlag','')='1')::text returned
         from records_data where tenant_id=$1 and kind='legacy.full.clrkdml'`, [tenantId]);
    const lineSumR = await pool.query<{ lines: string; qty: string }>(
      `select count(*)::text lines,
              coalesce(sum(coalesce(nullif(doc->>'sl','')::numeric,0)),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.clrkdnr'`, [tenantId]);
    const sm = sumR.rows[0];
    const lm = lineSumR.rows[0];

    return {
      items: rows.rows.map((r) => ({
        id: r.no,
        receiptNo: r.no,
        inDate: r.in_date ?? '',
        supplierCode: r.supplier_code,
        supplierName: r.supplier_name ?? '',
        warehouse: r.warehouse,
        handler: r.handler,
        createdBy: r.created_by,
        statusRaw: r.status_raw,
        docType: r.doc_type,
        sourceRaw: r.source_raw,
        isReturn: String(r.is_return) === '1',
        lineCount: Number(r.line_cnt ?? 0),
        qty: round2(Number(r.qty ?? 0)),
        amount: round2(Number(r.amount ?? 0)),
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      summary: {
        orders: Number(sm?.orders ?? 0),
        lines: Number(lm?.lines ?? 0),
        amountTotal: round2(Number(sm?.amount ?? 0)),
        qtyTotal: round2(Number(lm?.qty ?? 0)),
        suppliers: Number(sm?.suppliers ?? 0),
        returnedOrders: Number(sm?.returned ?? 0),
      },
      filters: { view, keyword: keyword || null },
      note: '入库单 clrkdml 4,610 / 明细 clrkdnr 9,808；行单价为 0 的 0 行；'
        + '单头金额与行汇总差异 <0.04%，金额直接用单头。出库那一半见「现场领料与材料出库」。',
    };
  });

  routes.set('GET page/inventoryReceipts/{}/lines', async (input) => {
    const rkdh = (paramsOf(input)['0'] ?? '').trim();
    if (!rkdh) throw pageFail('MISSING_RECEIPT_NO', '入库单号必填', 400);
    const tenantId = currentTenantId();
    const head = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.clrkdml'
          and btrim(doc->>'rkdh')=$2 limit 1`, [tenantId, rkdh]);
    if (!head.rowCount) throw pageFail('NOT_FOUND', `入库单 ${rkdh} 不存在`, 404);
    const lines = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.clrkdnr'
          and btrim(doc->>'rkdh')=$2`, [tenantId, rkdh]);
    const items = lines.rows.map((r) => {
      const d = r.doc;
      const qty = n(d.sl);
      const price = n(d.dj);
      return {
        materialCode: String(d.cldm ?? ''),
        quantity: round2(qty),
        unitPrice: round2(price),
        amount: round2(Number(d.je ?? 0)),
        pieceWeight: round2(n(d.csj)),
      };
    });
    const h = head.rows[0].doc;
    return {
      receiptNo: rkdh,
      inDate: String(h.rksj ?? '').slice(0, 10),
      supplierCode: String(h.gysdm ?? ''),
      warehouse: String(h.dfck ?? ''),
      handler: String(h.jsr ?? ''),
      headAmount: round2(n(h.je)),
      lineAmount: round2(items.reduce((s, x) => s + x.amount, 0)),
      items,
      total: items.length,
      note: '明细金额取现有行 je；与「数量×单价」在入库侧一致（实测差异 <0.04%）。',
    };
  });

  routes.set('GET page/systemOverview', async () => {
    const tenantId = currentTenantId();
    // 只数"业务主干"的表，且都有索引/主键；records_data 这种大留档表单独给 kind 数，不做全表 count。
    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from sales_order)::text        so,
         (select count(*) from sales_order_line)::text   sol,
         (select count(*) from production_order)::text   po,
         (select count(*) from work_operation)::text     wo,
         (select count(*) from purchase_order)::text     pur,
         (select count(*) from goods_receipt)::text      gr,
         (select count(*) from delivery)::text           dlv,
         (select count(*) from item)::text               item,
         (select count(distinct customer_id) from sales_order)::text cust,
         (select count(*) from business_partner where code not like 'LEGACY%')::text partner,
         (select count(distinct kind) from records_data where tenant_id=$1)::text kinds`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    const n = (v: string | undefined) => Number(v ?? 0);
    return {
      cards: [
        { key: 'so', label: '销售订单', value: n(x.so), link: '#/trace/order' },
        { key: 'sol', label: '订单行', value: n(x.sol), link: '#/planning/order-outcome' },
        { key: 'po', label: '生产工单', value: n(x.po), link: '#/x/shop-floor' },
        { key: 'wo', label: '作业', value: n(x.wo), link: '#/x/work-report' },
        { key: 'pur', label: '采购单', value: n(x.pur), link: '#/purchase/journeys' },
        { key: 'gr', label: '入库单', value: n(x.gr), link: '#/purchase/journeys' },
        { key: 'dlv', label: '发货单', value: n(x.dlv), link: '#/stock/warehouse-journey' },
        { key: 'item', label: '物料', value: n(x.item), link: '#/stock/inventory' },
        { key: 'cust', label: '往来客户', value: n(x.cust), link: '#/finance/customer-credit' },
      ],
      source: { kinds: n(x.kinds) },
      note: '数字为当前库实查行数；点卡片进入对应页面。',
    };
  });

  return routes;
}
