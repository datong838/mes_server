/**
 * transport-delivery-summary.page.ts —— 运输、签收、退回与费用真实口径（2026-12-10 Q44）
 *
 * 运输交付页（路由 /page/transport-delivery）0 请求：运输单、签收、退回与运费费用
 * 来自 TransportDeliveryWorkspace.tsx + financeReturnModel.ts 的演练编号（4 处 DEMO-）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   全 0：delivery_pick_scope_balance、transport_freight_expense_application
 *   真：老库发货单 xsfhdml **7,359 张**、发货明细 xsfhdnr 31,661、发货流水 xsfhdFlow 44,176
 *   → **发货是真的（7,359 张），但运输/签收/退回/运费这四件事在新库一片空白**。
 *
 * 端点：GET page/transport-delivery-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface TransportDeliverySummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const TRANSPORT_DELIVERY_SUMMARY_PAGES: TransportDeliverySummaryRouteDef[] = [
  { path: 'page/transport-delivery-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createTransportDeliverySummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/transport-delivery-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from delivery_pick_scope_balance where tenant_id = $1)::text      as pick_balances,
         (select count(*) from transport_freight_expense_application where tenant_id = $1)::text as freight_apps,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.xsfhdml')::text                                          as shipments,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.xsfhdnr')::text                                          as shipment_lines,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.xsfhdFlow')::text                                        as shipment_flows`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        pickBalances: num(x.pick_balances),
        freightApplications: num(x.freight_applications),
        shipments: num(x.shipments),
        shipmentLines: num(x.shipment_lines),
        shipmentFlows: num(x.shipment_flows),
      },
      note: '发货是真的：老库发货单 7,359 张、明细 31,661 行、流水 44,176 条。'
        + '但运输单、签收、退回与运费费用在新库全空：delivery_pick_scope_balance 0、'
        + 'transport_freight_expense_application 0 —— 货发出去了，运输与签收环节没有记录。'
        + '本页的运输单、签收、退回与运费均为办理流程演练。',
    };
  });

  return routes;
}
