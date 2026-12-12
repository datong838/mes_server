/**
 * payment-allocation-reality.page.ts —— 收款核销页的真数底（2026-12-10 Q68）
 *
 * 页面 /page/payment-allocation 原来写死：收款单 SK-2026-0412（¥120,000，基本户尾号 1234，结算会计周宁）、
 * 两张应收单 YS-2026-0187/0188（SO-2026-0311/0324，16 万/4 万）。
 *
 * 实测（2026-12-10）：
 *   · payment / payment_use_scope / payment_use_event / payment_bank_event 全 0 行
 *     → 一次收款都没有登记过，核销无从发生
 *   · 应收侧的真实载体是老库销售结算单：xsjsdml 2 张（jsdh 2026020001…）/ xsjsdnr 16 行
 *   · 客户编码用 xsjsdml.khdm 反查 business_partner.code
 *
 * 端点：
 *   GET page/payment-allocation-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface PaymentAllocationRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PAYMENT_ALLOCATION_REALITY_PAGES: PaymentAllocationRealityRouteDef[] = [
  { path: 'page/payment-allocation-reality', method: 'GET', kind: 'query' },
];

export function createPaymentAllocationRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/payment-allocation-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const summary = await pool.query(
      `select
         (select count(*)::int from payment where tenant_id=$1) payments,
         (select count(*)::int from payment_use_scope where tenant_id=$1) uses,
         (select count(*)::int from payment_bank_event where tenant_id=$1) bank_events,
         (select count(*)::int from records_data where tenant_id=$1 and kind='legacy.full.xsjsdml') settle_headers,
         (select count(*)::int from records_data where tenant_id=$1 and kind='legacy.full.xsjsdnr') settle_lines`,
      [tenantId],
    );

    const settles = await pool.query(
      `select d.doc->>'jsdh' jsdh,
              d.doc->>'khdm' khdm,
              coalesce(nullif(d.doc->>'zje','')::numeric,0)::text zje,
              coalesce(nullif(d.doc->>'zsl','')::numeric,0)::text zsl,
              coalesce(d.doc->>'jsrq','') jsrq,
              coalesce(bp.name,'') customer_name
         from records_data d
         left join business_partner bp on bp.tenant_id=d.tenant_id and bp.code=d.doc->>'khdm'
        where d.tenant_id=$1 and d.kind='legacy.full.xsjsdml'
        order by d.doc->>'jsdh' desc`,
      [tenantId],
    );

    const s = summary.rows[0] ?? {};
    return {
      summary: {
        payments: s.payments ?? 0,
        uses: s.uses ?? 0,
        bankEvents: s.bank_events ?? 0,
        settleHeaders: s.settle_headers ?? 0,
        settleLines: s.settle_lines ?? 0,
      },
      settles: settles.rows.map((r) => ({
        settleNo: r.jsdh,
        customerCode: r.khdm,
        customerName: r.customer_name || r.khdm,
        amount: String(r.zje),
        quantity: String(r.zsl),
        settleDate: String(r.jsrq).slice(0, 10),
      })),
    };
  });

  return routes;
}
