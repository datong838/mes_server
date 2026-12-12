/**
 * finance-reality.page.ts —— 资金/报价/税务/工资域的真实动作口径（2026-12-10 Q68）
 *
 * 为什么建这个端点：一批「财务审阅」页（资金预测审阅 / 应收预览 / 报价审阅 / 客户信用 /
 * 税负对照 / 工资审阅）原来把计划号、金额、客户、责任岗全写死在页面常量里
 * （如 JZ-2026-12 预计收款 ¥300,000、BJ-2026-1218 含税 ¥11,300）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   fund_plan 0 / fund_plan_line 0 / cash_account_movement 0 / payment 0
 *   customer_quote 0 / customer_quote_line 0 / customer_quote_revision 0 / quote_lifecycle_event 0
 *   tax_document 0 / credit_policy_revision 0 / receivable_interest_run 0
 *   payroll_run 1 / payroll_line 1（迁移占位，不是已算过的工资单）
 *   sales_order 里不同 customer_id 35 个（真客户身份，无独立客户主表）
 * → 这些域「一次业务动作都没发生过」，页面只能显示空态 + 说明缺哪张表，
 *   不能拿编好的计划号与金额当记录展示。
 *
 * 端点：GET page/finance-reality-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface FinanceRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const FINANCE_REALITY_PAGES: FinanceRealityRouteDef[] = [
  { path: 'page/finance-reality-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createFinanceRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/finance-reality-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from fund_plan where tenant_id = $1)::text                as fund_plans,
         (select count(*) from fund_plan_line where tenant_id = $1)::text           as fund_plan_lines,
         (select count(*) from cash_account_movement where tenant_id = $1)::text    as cash_movements,
         (select count(*) from payment where tenant_id = $1)::text                  as payments,
         (select count(*) from customer_quote where tenant_id = $1)::text           as quotes,
         (select count(*) from customer_quote_line where tenant_id = $1)::text      as quote_lines,
         (select count(*) from customer_quote_revision where tenant_id = $1)::text  as quote_revisions,
         (select count(*) from tax_document where tenant_id = $1)::text             as tax_docs,
         (select count(*) from credit_policy_revision where tenant_id = $1)::text   as credit_policies,
         (select count(*) from receivable_interest_run where tenant_id = $1)::text  as receivable_runs,
         (select count(*) from payroll_run where tenant_id = $1)::text              as payroll_runs,
         (select count(*) from payroll_adjustment where tenant_id = $1)::text         as payroll_adjustments,
         (select count(*) from payroll_employee_statement where tenant_id = $1)::text as payroll_statements,
         (select count(*) from payroll_payment_allocation where tenant_id = $1)::text as payroll_allocations,
         (select count(*) from cash_vault where tenant_id = $1)::text                     as cash_vaults,
         (select count(*) from cash_vault_custody_event where tenant_id = $1)::text       as cash_custody,
         (select count(*) from cash_account_opening where tenant_id = $1)::text           as cash_openings,
         (select count(*) from expense_document where tenant_id = $1)::text               as expense_docs,
         (select count(*) from expense_lifecycle_event where tenant_id = $1)::text        as expense_events,
         (select count(*) from transport_freight_expense_application where tenant_id = $1)::text as freight_apps,
         (select count(*) from payroll_line where tenant_id = $1)::text             as payroll_lines,
         (select count(distinct customer_id) from sales_order where tenant_id = $1)::text as customers,
         (select count(*) from cost_calculation where tenant_id = $1)::text            as cost_calcs,
         (select count(*) from cost_source_allocation where tenant_id = $1)::text      as cost_allocs,
         (select count(*) from material_requisition where tenant_id = $1)::text         as requisitions,
         (select count(*) from material_requisition_line where tenant_id = $1)::text    as requisition_lines,
         (select count(*) from demand_request where tenant_id = $1)::text               as demand_requests`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        fundPlans: num(x.fund_plans),
        fundPlanLines: num(x.fund_plan_lines),
        cashMovements: num(x.cash_movements),
        payments: num(x.payments),
        quotes: num(x.quotes),
        quoteLines: num(x.quote_lines),
        quoteRevisions: num(x.quote_revisions),
        taxDocs: num(x.tax_docs),
        creditPolicies: num(x.credit_policies),
        receivableRuns: num(x.receivable_runs),
        payrollRuns: num(x.payroll_runs),
        payrollLines: num(x.payroll_lines),
        payrollAdjustments: num(x.payroll_adjustments),
        payrollStatements: num(x.payroll_statements),
        payrollAllocations: num(x.payroll_allocations),
        cashVaults: num(x.cash_vaults),
        cashCustody: num(x.cash_custody),
        cashOpenings: num(x.cash_openings),
        expenseDocs: num(x.expense_docs),
        expenseEvents: num(x.expense_events),
        freightApps: num(x.freight_apps),
        customers: num(x.customers),
        costCalcs: num(x.cost_calcs),
        costAllocs: num(x.cost_allocs),
        requisitions: num(x.requisitions),
        requisitionLines: num(x.requisition_lines),
        demandRequests: num(x.demand_requests),
      },
      note:
        '资金计划、资金流水、付款、报价、税票、信用政策、应收计息、工资单在本库都没有业务记录'
        + '（fund_plan / cash_account_movement / payment / customer_quote / tax_document / '
        + 'credit_policy_revision / receivable_interest_run 全 0 行；payroll_run 与 payroll_line 各 1 行是迁移占位）。'
        + '真客户主数据 35 个。这些页面不得展示编好的计划号与金额，只能如实显示空态并说明缺少哪张表。',
    };
  });

  return routes;
}
