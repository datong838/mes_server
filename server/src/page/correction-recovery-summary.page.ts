/**
 * correction-recovery-summary.page.ts —— 更正与恢复真实口径（2026-12-10 Q30）
 *
 * 更正恢复页此前 0 请求，五个更正家族（报工劳动更正 / 盘点差异调整 / 付款核销反向 /
 * 工资调整草稿 / 有限工程切换）的计划、范围、载荷、批准、应用回执全部来自
 * dataDictionary.json + fixtures.json（DEMO-RECOVERY-* 约 1,596 处）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   更正/恢复契约表 14 张**全 0 行**：business_correction_plan、correction_application、
 *   correction_scope、correction_payload_revision、correction_domain_execution_binding、
 *   engineering_change_plan / _target、stock_count_adjustment、payroll_adjustment、
 *   report_labor_correction、report_physical_correction_event、
 *   labor_correction_cost_handling_event / _impact、settlement_allocation_reversal。
 *   老库也**没有独立更正单表**（billCancel / wlztz / wlpdjl 等 legacy.schema.* 只有 1 行探针）。
 *   但可被更正的业务底数真实存在：报工 produceWorkers / 日工时 statWorkerDaily /
 *   付款明细 orderPayDet / 盘点单 clpdbml 与其明细 clpdbnr。
 *
 * 端点：GET page/correction-recovery-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface CorrectionRecoverySummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const CORRECTION_RECOVERY_SUMMARY_PAGES: CorrectionRecoverySummaryRouteDef[] = [
  { path: 'page/correction-recovery-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createCorrectionRecoverySummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/correction-recovery-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const contract = await pool.query<Record<string, string>>(
      `select
         (select count(*) from business_correction_plan where tenant_id = $1)::text            as correction_plans,
         (select count(*) from correction_application where tenant_id = $1)::text              as correction_applications,
         (select count(*) from correction_scope where tenant_id = $1)::text                    as correction_scopes,
         (select count(*) from correction_payload_revision where tenant_id = $1)::text         as correction_payloads,
         (select count(*) from correction_domain_execution_binding where tenant_id = $1)::text as correction_bindings,
         (select count(*) from engineering_change_plan where tenant_id = $1)::text             as engineering_plans,
         (select count(*) from engineering_change_target where tenant_id = $1)::text           as engineering_targets,
         (select count(*) from stock_count_adjustment where tenant_id = $1)::text              as stock_adjustments,
         (select count(*) from payroll_adjustment where tenant_id = $1)::text                  as payroll_adjustments,
         (select count(*) from report_labor_correction where tenant_id = $1)::text              as labor_corrections,
         (select count(*) from report_physical_correction_event where tenant_id = $1)::text     as physical_corrections,
         (select count(*) from labor_correction_cost_handling_event where tenant_id = $1)::text as labor_cost_events,
         (select count(*) from settlement_allocation_reversal where tenant_id = $1)::text       as allocation_reversals`,
      [tenantId],
    );
    const c = contract.rows[0] ?? {};

    const legacy = await pool.query<Record<string, string>>(
      `select
         count(*) filter (where kind = 'legacy.full.produceWorkers')::text    as report_rows,
         count(*) filter (where kind = 'statWorkerDaily')::text               as labor_days,
         count(*) filter (where kind = 'legacy.full.orderPayDet')::text       as payment_rows,
         count(*) filter (where kind = 'legacy.full.clpdbml')::text           as stocktake_orders,
         count(*) filter (where kind = 'legacy.full.clpdbnr')::text           as stocktake_lines
         from records_data
        where tenant_id = $1
          and kind in ('legacy.full.produceWorkers','statWorkerDaily','legacy.full.orderPayDet',
                       'legacy.full.clpdbml','legacy.full.clpdbnr')`,
      [tenantId],
    );
    const l = legacy.rows[0] ?? {};

    return {
      summary: {
        correctionPlans: num(c.correction_plans),
        correctionApplications: num(c.correction_applications),
        correctionScopes: num(c.correction_scopes),
        correctionPayloads: num(c.correction_payloads),
        correctionBindings: num(c.correction_bindings),
        engineeringPlans: num(c.engineering_plans),
        engineeringTargets: num(c.engineering_targets),
        stockAdjustments: num(c.stock_adjustments),
        payrollAdjustments: num(c.payroll_adjustments),
        laborCorrections: num(c.labor_corrections),
        physicalCorrections: num(c.physical_corrections),
        laborCostEvents: num(c.labor_cost_events),
        allocationReversals: num(c.allocation_reversals),
        reportRows: num(l.report_rows),
        laborDays: num(l.labor_days),
        paymentRows: num(l.payment_rows),
        stocktakeOrders: num(l.stocktake_orders),
        stocktakeLines: num(l.stocktake_lines),
      },
      note: '更正与恢复的契约表 14 张全部 0 行（更正计划 / 应用 / 范围 / 载荷 / 领域绑定 / '
        + '工程变更计划与目标 / 盘点差异调整 / 工资调整 / 报工更正 / 实物更正 / 劳动成本处理 / 核销反向），'
        + '现有数据也没有独立更正单表（billCancel、wlztz、wlpdjl 等只有 1 行 schema 探针）。'
        + '可以更正、但从未被更正的业务底数是真的：报工记录、日工时、付款明细、盘点单及其明细。'
        + '本页的五个更正家族与所有 DRILL- 编号均为办理流程演练，不是任何一次真实更正结果。',
    };
  });

  return routes;
}
