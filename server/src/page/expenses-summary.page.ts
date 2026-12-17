/**
 * expenses-summary.page.ts —— 费用与报销真实口径（2026-12-10 Q40）
 *
 * 费用页（费用出生 / 未来使用资格 / 已发生成本 / 真实付款，路由 /page/expenses）0 请求：
 * 费用单据、生命周期事件、分摊与回执全来自 expenseModel.ts（10 处 DEMO-）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   全 0：expense_document、expense_lifecycle_control、expense_lifecycle_event、
 *        transport_freight_expense_application、commission_expense_allocation、
 *        mold_maintenance_expense_allocation
 *   老库：other_sellfee_catalog / other_sellfee_details 各只有 **1 行**（schema 探针，没导数据）
 *   → **费用域一条数据都没有**（不是「很少」，是 0 / 0）。
 *
 * 端点：GET page/expenses-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ExpensesSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const EXPENSES_SUMMARY_PAGES: ExpensesSummaryRouteDef[] = [
  { path: 'page/expenses-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createExpensesSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/expenses-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from expense_document where tenant_id = $1)::text                            as expense_docs,
         (select count(*) from expense_lifecycle_control where tenant_id = $1)::text                   as lifecycle_controls,
         (select count(*) from expense_lifecycle_event where tenant_id = $1)::text                      as lifecycle_events,
         (select count(*) from transport_freight_expense_application where tenant_id = $1)::text        as freight_apps,
         (select count(*) from commission_expense_allocation where tenant_id = $1)::text                as commission_allocs,
         (select count(*) from mold_maintenance_expense_allocation where tenant_id = $1)::text          as mold_allocs,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.schema.other_sellfee_catalog')::text                                     as legacy_fee_catalog,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.schema.other_sellfee_details')::text                                     as legacy_fee_details,
         (select count(*) from employee where tenant_id = $1)::text                                     as employees`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        expenseDocuments: num(x.expense_docs),
        lifecycleControls: num(x.lifecycle_controls),
        lifecycleEvents: num(x.lifecycle_events),
        freightApplications: num(x.freight_apps),
        commissionAllocations: num(x.commission_allocs),
        moldMaintenanceAllocations: num(x.mold_allocs),
        legacyFeeCatalog: num(x.legacy_fee_catalog),
        legacyFeeDetails: num(x.legacy_fee_details),
        employees: num(x.employees),
      },
      note: '费用域一条数据都没有：expense_document、expense_lifecycle_control、expense_lifecycle_event、'
        + 'transport_freight_expense_application、commission_expense_allocation、'
        + 'mold_maintenance_expense_allocation 全部 0 行；现有的其他销售费用目录/明细也只有 1 行 schema 探针，'
        + '没有真实费用数据被导入。本页的费用出生、使用资格、已发生成本与付款均为办理流程演练。',
    };
  });

  return routes;
}
