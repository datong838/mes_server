/**
 * inventory-reservation-reality.page.ts —— 库存预约页的真数底（2026-12-10 Q68）
 *
 * 页面 /page/inventory-reservation 原来写死：工单 MO-2026-073、物料批次 FG-2026-031、成品仓 B-02、
 * 预约 60 支 / 已领 40 支 / 余 20 支 / 退回 5 支，仓管员「李敏」。
 *
 * 实测（2026-12-10）：
 *   · inventory_reservation 0 行、inventory_dimension_reservation 0 行、inventory_dimension_hold_transfer 0 行
 *     → 一次预约都没登记过，领料与退料也就无从发生
 *   · 可核对的真资料是真的：material_lot 6,413 批、location 93 个库位、production_order 39,035 张工单
 *
 * 端点：GET page/inventory-reservation-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface InventoryReservationRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const INVENTORY_RESERVATION_REALITY_PAGES: InventoryReservationRouteDef[] = [
  { path: 'page/inventory-reservation-reality', method: 'GET', kind: 'query' },
];

export function createInventoryReservationRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/inventory-reservation-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query(
      `select
         (select count(*)::int from inventory_reservation where tenant_id=$1) reservations,
         (select count(*)::int from inventory_dimension_reservation where tenant_id=$1) dimension_reservations,
         (select count(*)::int from inventory_dimension_hold_transfer where tenant_id=$1) hold_transfers,
         (select count(*)::int from inventory_balance where tenant_id=$1) balances,
         (select count(*)::int from material_lot where tenant_id=$1) lots,
         (select count(*)::int from location where tenant_id=$1) locations,
         (select count(*)::int from production_order where tenant_id=$1) production_orders`,
      [tenantId],
    );
    const s = r.rows[0] ?? {};
    return {
      summary: {
        reservations: num(s.reservations, 0),
        dimensionReservations: num(s.dimension_reservations, 0),
        holdTransfers: num(s.hold_transfers, 0),
        balances: num(s.balances, 0),
        lots: num(s.lots, 0),
        locations: num(s.locations, 0),
        productionOrders: num(s.production_orders, 0),
      },
    };
  });

  return routes;
}
