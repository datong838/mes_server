/**
 * cost-allocation-reality.page.ts —— 材料费用归属页的真数底（2026-12-10 Q68）
 *
 * 页面 /page/cost-allocation 原来写死两张生产单（SC-2026-026/027）、材料费用单 FY-2026-018、
 * 费用总金额 10,000 元、原归属 70%/30%、成本会计「罗敏」——全部是编的。
 *
 * 实测（2026-12-10）：
 *   · cost_calculation 0 行、cost_calculation_context 0 行、cost_publication_event / scope 0 行、
 *     cost_source_allocation 0 行、material_use_cost_reallocation 0 行
 *     → 成本一次都没计算过，所以不存在「材料费用单」与「原归属比例」
 *   · production_order 39,035 张（全 draft），其中 9,870 张挂真物料（其余挂 LEGACY_DEFAULT_item 锚点）
 *     → 可归属对象是真的，但可归属的「费用」是 0
 *
 * 端点：
 *   GET page/cost-allocation-reality
 *     summary  各成本表行数 + 生产单底数
 *     orders   前 8 张挂真物料的生产单（供选择参考，不代表已有成本）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface CostAllocationRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const COST_ALLOCATION_PAGES: CostAllocationRouteDef[] = [
  { path: 'page/cost-allocation-reality', method: 'GET', kind: 'query' },
];

export function createCostAllocationHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/cost-allocation-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const summary = await pool.query(
      `select
         (select count(*)::int from cost_calculation where tenant_id=$1) cost_calculations,
         (select count(*)::int from cost_calculation_context where tenant_id=$1) cost_contexts,
         (select count(*)::int from cost_source_allocation where tenant_id=$1) source_allocations,
         (select count(*)::int from cost_publication_event where tenant_id=$1) publications,
         (select count(*)::int from material_use_cost_reallocation where tenant_id=$1) reallocations,
         (select count(*)::int from production_order where tenant_id=$1) production_orders,
         (select count(*)::int from production_order po join item i on i.id=po.item_id
            where po.tenant_id=$1 and i.code not like 'LEGACY%') orders_with_item`,
      [tenantId],
    );

    const orders = await pool.query(
      `select po.order_no,
              coalesce(i.code,'') item_code,
              coalesce(i.name,'') item_name,
              coalesce(po.planned_qty,0)::text planned_qty,
              po.status
         from production_order po
         join item i on i.id = po.item_id
        where po.tenant_id = $1 and i.code not like 'LEGACY%'
        order by po.order_no desc
        limit 8`,
      [tenantId],
    );

    const s = summary.rows[0] ?? {};
    return {
      summary: {
        costCalculations: s.cost_calculations ?? 0,
        costContexts: s.cost_contexts ?? 0,
        sourceAllocations: s.source_allocations ?? 0,
        publications: s.publications ?? 0,
        reallocations: s.reallocations ?? 0,
        productionOrders: s.production_orders ?? 0,
        ordersWithItem: s.orders_with_item ?? 0,
      },
      orders: orders.rows.map((r) => ({
        orderNo: r.order_no,
        itemCode: r.item_code,
        itemName: r.item_name,
        plannedQty: String(r.planned_qty),
        status: r.status,
      })),
    };
  });

  return routes;
}
