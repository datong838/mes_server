/**
 * production-source-reality.page.ts —— 需求齐套与生产来源的真数底（2026-12-11 Q79）
 *
 * 页面 /page/production-sources 的编制区原来整套读 productionSourcesVisual/fixtures.json：
 * 「独立合成教学原件」+ 一厂·6063型材 / 规格第7版·路线第4版·用料第6版 / 计划主量 100 支 /
 * 已分配 80 支·未分配 40 支 / 2026-10-26 时点 / 「已发布，查原回执」。
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   · production_order 39,035 张，全部 status='draft'（39,006 张有计划量，29 张计划量 0）
 *   · spec_revision_id / route_revision_id / item_id 引用 100% 有效（悬空 0）
 *   · bom_revision_id 39,035 张全空 —— 每张工单都没有用料版本
 *   · production_source_origin 0 行 —— 没有任何一张工单记录了「从哪张订单来」
 *   · item 与 uom 只有 LEGACY_DEFAULT 占位（品名=编码、单位=LEGACY_DEFAULT_uom）
 *   · site 唯一 XIDE-01 旭德铝制品；product_spec_revision 有真实 revision_no
 *
 * 端点：
 *   GET page/production-source-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ProductionSourceRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PRODUCTION_SOURCE_REALITY_PAGES: ProductionSourceRealityRouteDef[] = [
  { path: 'page/production-source-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createProductionSourceRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/production-source-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from production_order where tenant_id=$1) production_orders,
         (select count(*)::int from production_order where tenant_id=$1 and status='draft') draft_orders,
         (select count(*)::int from production_order where tenant_id=$1 and planned_qty > 0) qty_gt0,
         (select count(*)::int from production_order where tenant_id=$1 and planned_qty <= 0) qty_zero,
         (select count(*)::int from production_order where tenant_id=$1 and bom_revision_id is null) bom_missing,
         (select count(*)::int from production_order where tenant_id=$1 and spec_revision_id is null) spec_missing,
         (select count(*)::int from production_order where tenant_id=$1 and route_revision_id is null) route_missing,
         (select count(*)::int from production_source_origin where tenant_id=$1) source_origins,
         (select count(distinct production_order_id)::int from production_source_origin where tenant_id=$1) orders_with_origin,
         (select count(*)::int from sales_order where tenant_id=$1) sales_orders,
         (select count(*)::int from product_spec where tenant_id=$1) specs,
         (select count(*)::int from product_spec_revision where tenant_id=$1) spec_revisions,
         (select count(*)::int from route_revision where tenant_id=$1) route_revisions`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    // 列表口径：按交期倒序取最近 20 张有计划量的真实工单（计划量为 0 的 29 张不入列表，单独计数）。
    const list = await pool.query(
      `select po.order_no, po.status, po.planned_qty::text planned_qty,
              po.planned_pieces::text planned_pieces, po.planned_weight_kg::text planned_weight_kg,
              po.due_at, po.priority,
              u.code uom_code, u.name uom_name,
              i.code item_code, i.name item_name,
              s.code site_code, s.name site_name,
              psr.revision_no spec_rev_no,
              rr.revision_no route_rev_no, rr.code route_code,
              (po.bom_revision_id is not null) has_bom,
              (select count(*)::int from production_source_origin o where o.production_order_id = po.id) origins
         from production_order po
         left join uom u on u.id = po.uom_id
         left join item i on i.id = po.item_id
         left join site s on s.id = po.site_id
         left join product_spec_revision psr on psr.id = po.spec_revision_id
         left join route_revision rr on rr.id = po.route_revision_id
        where po.tenant_id = $1 and po.planned_qty > 0
        order by po.due_at desc nulls last, po.order_no desc
        limit 20`,
      [tenantId],
    );

    const orders = list.rows.map((r: Record<string, unknown>) => ({
      orderNo: String(r.order_no ?? ''),
      status: String(r.status ?? ''),
      plannedQty: String(r.planned_qty ?? '0'),
      plannedPieces: r.planned_pieces === null || r.planned_pieces === undefined ? null : String(r.planned_pieces),
      plannedWeightKg: r.planned_weight_kg === null || r.planned_weight_kg === undefined ? null : String(r.planned_weight_kg),
      dueAt: r.due_at ? new Date(r.due_at as string).toISOString() : '',
      priority: num(r.priority),
      uomCode: String(r.uom_code ?? ''),
      uomName: String(r.uom_name ?? ''),
      itemCode: String(r.item_code ?? ''),
      itemName: String(r.item_name ?? ''),
      siteCode: String(r.site_code ?? ''),
      siteName: String(r.site_name ?? ''),
      specRevisionNo: r.spec_rev_no === null || r.spec_rev_no === undefined ? '' : String(r.spec_rev_no),
      routeRevisionNo: r.route_rev_no === null || r.route_rev_no === undefined ? '' : String(r.route_rev_no),
      routeCode: String(r.route_code ?? ''),
      hasBom: r.has_bom === true,
      sourceOriginCount: num(r.origins),
    }));

    const sourceOrigins = num(c.source_origins);
    return {
      summary: {
        productionOrders: num(c.production_orders),
        draftOrders: num(c.draft_orders),
        qtyGt0: num(c.qty_gt0),
        qtyZero: num(c.qty_zero),
        bomMissing: num(c.bom_missing),
        specMissing: num(c.spec_missing),
        routeMissing: num(c.route_missing),
        sourceOrigins,
        ordersWithOrigin: num(c.orders_with_origin),
        salesOrders: num(c.sales_orders),
        specs: num(c.specs),
        specRevisions: num(c.spec_revisions),
        routeRevisions: num(c.route_revisions),
      },
      orders,
      orderListNote: '按交期倒序取最近 20 张有计划量的真实工单；计划量为 0 的工单不入列表。',
      // 来源追溯 0 行 → 本页任何「编制/批准/发布」都没有前置原件。
      authoringAvailable: false,
      authoringBlockedReason:
        `真库没有来源追溯与齐套依据，不能发布：production_source_origin 0 行（${num(c.orders_with_origin)} 张工单有来源记录）、`
        + `bom_revision_id 空 ${num(c.bom_missing).toLocaleString('zh-CN')} / ${num(c.production_orders).toLocaleString('zh-CN')} 张，`
        + `工单状态全部为 draft（${num(c.draft_orders).toLocaleString('zh-CN')} 张）。`,
      note: `生产工单 ${num(c.production_orders).toLocaleString('zh-CN')} 张（全部 draft，有计划量 ${num(c.qty_gt0).toLocaleString('zh-CN')} 张）、`
        + `产品规格 ${num(c.specs).toLocaleString('zh-CN')}（规格版本 ${num(c.spec_revisions).toLocaleString('zh-CN')}）、`
        + `工艺路线版本 ${num(c.route_revisions).toLocaleString('zh-CN')}、销售订单 ${num(c.sales_orders).toLocaleString('zh-CN')}。`
        + `而来源追溯 ${sourceOrigins} 条、有来源的工单 ${num(c.orders_with_origin)} 张 —— 工单在，但查不到它从哪张订单来。`,
    };
  });

  return routes;
}
