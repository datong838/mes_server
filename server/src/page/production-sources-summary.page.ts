/**
 * production-sources-summary.page.ts —— 生产来源与齐套真实口径（2026-12-10 Q41）
 *
 * 需求齐套与生产来源页（路由 /page/production-sources）0 请求：
 * 齐套来源、工程版、备库与批准回执来自 sourcesModel.ts + 页面内演练编号（8 处 DEMO-）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   生产工单 production_order 39,035（真）；sales_order 31,734 / sales_order_line 29,701（真）
 *   production_source_origin 0、schedule_booking_disposition 0 —— 新库没有「来源追溯」与「排程占用处置」记录
 *   工程侧：product_spec 10,473、route_revision 16,661（真）
 *   → 需求与工单是真的，但「这一张生产单从哪张订单/哪个工程版来」的溯源链是 0 条。
 *
 * 端点：GET page/production-sources-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ProductionSourcesSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PRODUCTION_SOURCES_SUMMARY_PAGES: ProductionSourcesSummaryRouteDef[] = [
  { path: 'page/production-sources-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createProductionSourcesSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/production-sources-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from production_order where tenant_id = $1)::text               as production_orders,
         (select count(*) from production_source_origin where tenant_id = $1)::text       as source_origins,
         (select count(*) from schedule_booking_disposition where tenant_id = $1)::text   as booking_dispositions,
         (select count(*) from sales_order where tenant_id = $1)::text                    as sales_orders,
         (select count(*) from sales_order_line where tenant_id = $1)::text               as sales_order_lines,
         (select count(*) from product_spec where tenant_id = $1)::text                   as specs,
         (select count(*) from route_revision where tenant_id = $1)::text                 as route_revisions`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    const sourceOrigins = num(x.source_origins);
    const bookingDispositions = num(x.booking_dispositions);

    return {
      summary: {
        productionOrders: num(x.production_orders),
        sourceOrigins,
        bookingDispositions,
        salesOrders: num(x.sales_orders),
        salesOrderLines: num(x.sales_order_lines),
        specs: num(x.specs),
        routeRevisions: num(x.route_revisions),
      },
      // 读数一律来自本次查询（2026-12-12 W2：路线粒度重构后 16,661 → 1,386）
      note: `需求与工单是真的：销售订单 ${num(x.sales_orders).toLocaleString('zh-CN')}`
        + `（明细 ${num(x.sales_order_lines).toLocaleString('zh-CN')}）、`
        + `生产工单 ${num(x.production_orders).toLocaleString('zh-CN')}、`
        + `产品规格 ${num(x.specs).toLocaleString('zh-CN')}、`
        + `工艺路线版本 ${num(x.route_revisions).toLocaleString('zh-CN')}。`
        + `来源追溯 ${sourceOrigins.toLocaleString('zh-CN')} 条（production_source_origin）、`
        + `排程占用处置 ${bookingDispositions.toLocaleString('zh-CN')} 条（schedule_booking_disposition）`
        + (sourceOrigins > 0
          ? ' —— 已有工单记录了来源链，其余工单仍查不到它从哪张订单、哪个工程版来。'
          : ' —— 工单存在，却查不到它从哪张订单、哪个工程版来的。')
        + '本页的齐套来源、备库与独立批准均为办理流程演练。',
    };
  });

  return routes;
}
