/**
 * subcontract-reality.page.ts —— 委外域真实口径（2026-12-10 Q68 · p046）
 *
 * 为什么建：委外加工协议页原来写死 XY-2026-018 / WW-2026-018、加工方「客户（未接入主数据）」、
 * 6063 型材 100 支、要求交期 2026-11-28、加工费 ¥2,000。
 * 实测：
 *   subcontract_order 2,030（老库委外单已迁移）
 *   subcontract_commercial_revision 0（商务版本 = 协议版本，一条都没有）
 *   subcontract_dispatch 0 / subcontract_dispatch_line 0（没有派工）
 *   subcontract_receipt 1（1 条收货）
 *   subcontract_direct_handover 0
 * 所以「协议」这件事在本库没有记录：有委外单，但没有协议版本、没有派工、几乎没收货。
 *
 * 端点：GET page/subcontract-reality-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface SubcontractRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SUBCONTRACT_REALITY_PAGES: SubcontractRealityRouteDef[] = [
  { path: 'page/subcontract-reality-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

export function createSubcontractRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/subcontract-reality-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from subcontract_order where tenant_id = $1)::text                  as orders,
         (select count(*) from subcontract_order where tenant_id = $1
            and coalesce(status,'') not like 'LEGACY%')::text                                 as orders_business,
         (select count(*) from subcontract_commercial_revision where tenant_id = $1)::text     as commercial,
         (select count(*) from subcontract_dispatch where tenant_id = $1)::text                as dispatches,
         (select count(*) from subcontract_dispatch_line where tenant_id = $1)::text           as dispatch_lines,
         (select count(*) from subcontract_receipt where tenant_id = $1)::text                 as receipts,
         (select count(*) from subcontract_direct_handover where tenant_id = $1)::text         as handovers`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        orders: num(x.orders),
        businessOrders: num(x.orders_business),
        commercialRevisions: num(x.commercial),
        dispatches: num(x.dispatches),
        dispatchLines: num(x.dispatch_lines),
        receipts: num(x.receipts),
        directHandovers: num(x.handovers),
      },
      note: '委外单是真的（subcontract_order 2,030 张，现有数据已迁移），但商务版本（协议版本）0 条、'
        + '派工 0 条、派工明细 0 条、收货仅 1 条、直接交接 0 条 —— '
        + '所以「加工协议」在本库没有记录，页面不得展示编造的协议号、加工方、数量与加工费。',
    };
  });

  return routes;
}
