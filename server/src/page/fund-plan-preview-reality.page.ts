/**
 * fund-plan-preview-reality.page.ts —— 期间资金计划页的真数底（2026-12-10 Q68）
 *
 * 页面 /page/fund-plan-preview 原来写死两期计划：JZ-2026-11（预计收 300,000 / 付 240,000、已收 240,000 / 已付 150,000、
 * 资金主管陈启）与 JZ-2026-12（260,000 / 290,000），外加 PL-2026-1101～1205 五条明细、瑞和铝业 / 南山铝业 /
 * 精工外协 / 顺达物流四个编造对象。
 *
 * 实测（2026-12-10）：
 *   · fund_plan 0 行、fund_plan_allocation 0 行、payment 0 行 → 一份资金计划都没编制过
 *   · 可核对真资料：老库客户往来余额 temp_yfkqc 844 行 / 136 个客户 / 余额合计 6,373.18 万元
 *
 * 端点：GET page/fund-plan-preview-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface FundPlanPreviewRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const FUND_PLAN_PREVIEW_PAGES: FundPlanPreviewRouteDef[] = [
  { path: 'page/fund-plan-preview-reality', method: 'GET', kind: 'query' },
];

export function createFundPlanPreviewHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/fund-plan-preview-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const plans = await pool.query(
      `select
         (select count(*)::int from fund_plan where tenant_id=$1) plans,
         (select count(*)::int from fund_plan_allocation where tenant_id=$1) allocations,
         (select count(*)::int from payment where tenant_id=$1) payments`,
      [tenantId],
    );
    const ledger = await pool.query(
      `select count(*)::int rows,
              count(distinct doc->>'khdm')::int customers,
              coalesce(round(sum(coalesce(nullif(doc->>'blanceAmount','')::numeric,0))),0)::text total
         from records_data
        where tenant_id=$1 and kind='legacy.full.temp_yfkqc'`,
      [tenantId],
    );

    const p = plans.rows[0] ?? {};
    const l = ledger.rows[0] ?? {};
    return {
      summary: {
        plans: num(p.plans, 0),
        allocations: num(p.allocations, 0),
        payments: num(p.payments, 0),
        ledgerRows: num(l.rows, 0),
        ledgerCustomers: num(l.customers, 0),
        ledgerTotal: String(l.total ?? '0'),
      },
    };
  });

  return routes;
}
