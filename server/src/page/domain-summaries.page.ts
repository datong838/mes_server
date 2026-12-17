/**
 * domain-summaries.page.ts —— 三个小页的真实口径（2026-12-10 Q45）
 *
 * 本卡一次收 3 个「只剩 1–3 处标记」的页面，按域各给一个只读汇总端点：
 *
 *   GET page/tooling-lifecycle-summary   模具生命周期（ToolingLifecycleWorkspace，/page/tooling-lifecycle）
 *     mold 10,924 真；mold_acceptance 0、mold_custody_control 0；老库模具使用记录 mjsyjl 6,805、tempMjxx 1,692
 *
 *   GET page/reporting-summary           报表与输出（ReportingWorkspace，/page/reporting）
 *     report_definition_revision / report_dataset_revision / report_data_snapshot /
 *     report_control_state / report_execution_binding 全 0；payroll_employee_statement 0
 *     → 一张报表定义都没有
 *
 *   GET page/customer-service-summary    售后与退回（CustomerServiceWorkspace，/page/customer-service）
 *     return_authorization / return_authorization_line / return_disposition_application 全 0；
 *     老库退货记录 thjlml / thjlnr 各只有 1 行 schema 探针（未迁移）；可售后订单 sales_order 31,734
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface DomainSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const DOMAIN_SUMMARIES_PAGES: DomainSummaryRouteDef[] = [
  { path: 'page/tooling-lifecycle-summary', method: 'GET', kind: 'query' },
  { path: 'page/reporting-summary', method: 'GET', kind: 'query' },
  { path: 'page/customer-service-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createDomainSummariesHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  // ── 模具生命周期 ────────────────────────────────────────────────
  routes.set('GET page/tooling-lifecycle-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from mold where tenant_id = $1)::text                  as molds,
         (select count(*) from mold_acceptance where tenant_id = $1)::text        as acceptances,
         (select count(*) from mold_custody_control where tenant_id = $1)::text   as custody_controls,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.mjsyjl')::text                                as legacy_usage,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.tempMjxx')::text                              as legacy_mold_info`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    return {
      summary: {
        molds: num(x.molds),
        acceptances: num(x.acceptances),
        custodyControls: num(x.custody_controls),
        legacyUsage: num(x.legacy_usage),
        legacyMoldInfo: num(x.legacy_mold_info),
      },
      note: '模具主数据是真的：新库 mold 10,924 副、现有数据模具信息 1,692 条、模具使用记录 mjsyjl 6,805 条。'
        + '但模具验收与保管控制在库里是 0（mold_acceptance 0、mold_custody_control 0）——'
        + '模具在册，验收与领用保管这条链没有记录。本页的寿命评估、验收与保管均为办理流程演练。',
    };
  });

  // ── 报表与输出 ──────────────────────────────────────────────────
  routes.set('GET page/reporting-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from report_definition_revision where tenant_id = $1)::text   as definitions,
         (select count(*) from report_dataset_revision where tenant_id = $1)::text      as datasets,
         (select count(*) from report_data_snapshot where tenant_id = $1)::text         as snapshots,
         (select count(*) from report_control_state where tenant_id = $1)::text         as control_states,
         (select count(*) from report_execution_binding where tenant_id = $1)::text     as executions,
         (select count(*) from payroll_employee_statement where tenant_id = $1)::text   as payroll_statements`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    return {
      summary: {
        definitions: num(x.definitions),
        datasets: num(x.datasets),
        snapshots: num(x.snapshots),
        controlStates: num(x.control_states),
        executions: num(x.executions),
        payrollStatements: num(x.payroll_statements),
      },
      note: '报表域一条都没有：report_definition_revision、report_dataset_revision、report_data_snapshot、'
        + 'report_control_state、report_execution_binding、payroll_employee_statement 全部 0 行 —— '
        + '连一张报表定义、一份工资单都没有生成过。报表编制、更正与发布在本系统没有承接表，页面不展示这些动作的结果；'
        + '真实的量只有现有报工完工明细（produceFinishDetails 307,199 行，按日报号归并成 1,462 张日报）。',
    };
  });

  // ── 售后与退回 ──────────────────────────────────────────────────
  routes.set('GET page/customer-service-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from return_authorization where tenant_id = $1)::text             as return_auths,
         (select count(*) from return_authorization_line where tenant_id = $1)::text        as return_auth_lines,
         (select count(*) from return_disposition_application where tenant_id = $1)::text   as return_dispositions,
         (select count(*) from sales_order where tenant_id = $1)::text                      as sales_orders,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.schema.thjlml')::text                                         as legacy_return_probe,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.schema.thjlnr')::text                                         as legacy_return_line_probe`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    return {
      summary: {
        returnAuthorizations: num(x.return_auths),
        returnAuthorizationLines: num(x.return_auth_lines),
        returnDispositions: num(x.return_dispositions),
        salesOrders: num(x.sales_orders),
        legacyReturnProbe: num(x.legacy_return_probe),
        legacyReturnLineProbe: num(x.legacy_return_line_probe),
      },
      note: '售后与退回一条都没有：return_authorization、return_authorization_line、'
        + 'return_disposition_application 全 0 行；现有退货记录 thjlml / thjlnr 各只有 1 行 schema 探针，'
        + '退货数据没有迁移过来。可售后底数是真的：销售订单 31,734 张。'
        + '本页的售后受理、退回授权与处置均为办理流程演练。',
    };
  });

  return routes;
}
