/**
 * sales-settlement-summary.page.ts —— 销售结算真实口径（2026-12-10 Q39）
 *
 * 销售结算页（结算来源与价税确认，路由 /page/sales-settlement）0 请求：
 * 结算案例、价税来源、客户证据、允许决定与回执全来自 SalesSettlementWorkspace.tsx 及其
 * 四个 CasePanel 的本地编号（12 处 DEMO-）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   新结算表：trade_settlement 0、settlement_allocation 0 —— 一次结算都没有落库
 *   老库：xsjsdml（销售结算单头）2、xsjsdnr（明细）16、sailBillDet（销售账单明细）102,699、
 *        orderPayDet（付款明细）8,531、hkhl（回款记录）1,601、hkhlHonourDet（回款承兑明细）457
 *   订单底数：sales_order 31,734、sales_order_line 29,701
 *   → 有海量发货/账单/回款，但**新结算单只有 0 条，老结算单只有 2 张**（老系统基本不用结算单）。
 *
 * 端点：GET page/sales-settlement-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface SalesSettlementSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SALES_SETTLEMENT_SUMMARY_PAGES: SalesSettlementSummaryRouteDef[] = [
  { path: 'page/sales-settlement-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createSalesSettlementSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/sales-settlement-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from trade_settlement where tenant_id = $1)::text          as settlements,
         (select count(*) from settlement_allocation where tenant_id = $1)::text      as allocations,
         (select count(*) from sales_order where tenant_id = $1)::text                as orders,
         (select count(*) from sales_order_line where tenant_id = $1)::text           as order_lines,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.xsjsdml')::text                                   as legacy_settlements,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.xsjsdnr')::text                                   as legacy_settlement_lines,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.sailBillDet')::text                               as bill_lines,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.orderPayDet')::text                               as payment_rows,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.hkhl')::text                                      as receipts,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.hkhlHonourDet')::text                             as receipt_honours,
         (select name from legal_entity where tenant_id = $1 order by created_at limit 1) as legal_entity_name`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        settlements: num(x.settlements),
        allocations: num(x.allocations),
        orders: num(x.orders),
        orderLines: num(x.order_lines),
        legacySettlements: num(x.legacy_settlements),
        legacySettlementLines: num(x.legacy_settlement_lines),
        billLines: num(x.bill_lines),
        paymentRows: num(x.payment_rows),
        receipts: num(x.receipts),
        receiptHonours: num(x.receipt_honours),
        legalEntityName: x.legal_entity_name ?? '',
      },
      note: '新结算表 trade_settlement / settlement_allocation 都是 0 行；现有系统的销售结算单也只有 2 张（明细 16 行）'
        + '——现有系统基本不用结算单，靠销售账单明细直接开票。'
        + '但底数是海量的：订单 31,734（明细 29,701）、销售账单明细 102,699、付款明细 8,531、'
        + '回款 1,601、回款承兑明细 457。本页只做来源与价税核对，不落结算单、不产生债务。',
    };
  });

  return routes;
}
