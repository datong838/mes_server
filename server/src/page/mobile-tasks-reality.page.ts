/**
 * mobile-tasks-reality.page.ts —— 移动待办页的真数底（2026-12-10 Q68）
 *
 * 页面 /page/mobile-tasks 原来写死两条待办：RW-2026-041「工序卡 SC-2026-102 · 班组长张师傅」、
 * RW-2026-042「移动任务接力草稿 · 质检员李岚」，doc 里还写死班组「甲班」与关联工序卡 SC-2026-102。
 *
 * 实测（2026-12-10）：移动待办没有独立表，它就是桌面任务的窄屏变体，真实可派工的底数在业务表里：
 *   production_order 39,035 张（全 draft）/ material_requisition 4,328 张 / purchase_order 4,070 张
 * 端点按「最近的真单」给出待办行，不编 RW 编号、不编人名与班组。
 *
 * 端点：GET page/mobile-tasks-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface MobileTasksRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MOBILE_TASKS_PAGES: MobileTasksRouteDef[] = [
  { path: 'page/mobile-tasks-reality', method: 'GET', kind: 'query' },
];

export function createMobileTasksHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/mobile-tasks-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from production_order where tenant_id=$1) production_orders,
         (select count(*)::int from material_requisition where tenant_id=$1) requisitions,
         (select count(*)::int from purchase_order where tenant_id=$1) purchase_orders`,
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
        where po.tenant_id = $1
          and po.order_no not like 'LEGACY%'
          and i.code not like 'LEGACY%'
        order by po.order_no desc
        limit 4`,
      [tenantId],
    );

    const c = counts.rows[0] ?? {};
    return {
      summary: {
        productionOrders: num(c.production_orders, 0),
        requisitions: num(c.requisitions, 0),
        purchaseOrders: num(c.purchase_orders, 0),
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
