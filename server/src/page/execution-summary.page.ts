/**
 * execution-summary.page.ts —— 现场执行真实口径（2026-12-10 Q38）
 *
 * 现场执行页（实际开始 / 阶段 / 结束 + 占用交接，路由 /page/production）0 请求：
 * 执行段落、占用、阶段与回执全来自 executionModel.ts（13 处 DEMO-）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   有：production_order 39,035、production_report 290,635、production_report_line 290,531
 *   无：schedule_assignment 0、schedule_assignment_resource 0、production_resource 0、
 *       operation_completion_projection 0
 *   → **报工数据海量真实，但「现场执行」这一层（排产占用 / 资源 / 阶段完成投影）一条都没有**。
 *     即：活儿干过、也报过工，但没有按「开始—阶段—结束」的执行段落记录。
 *
 * 端点：GET page/execution-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ExecutionSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const EXECUTION_SUMMARY_PAGES: ExecutionSummaryRouteDef[] = [
  { path: 'page/execution-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createExecutionSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/execution-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from production_order where tenant_id = $1)::text                     as orders,
         (select count(*) from production_report where tenant_id = $1)::text                    as reports,
         (select count(*) from production_report_line where tenant_id = $1)::text               as report_lines,
         (select count(*) from schedule_assignment where tenant_id = $1)::text                  as assignments,
         (select count(*) from schedule_assignment_resource where tenant_id = $1)::text         as assignment_resources,
         (select count(*) from production_resource where tenant_id = $1)::text                  as resources,
         (select count(*) from operation_completion_projection where tenant_id = $1)::text      as completions`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        orders: num(x.orders),
        reports: num(x.reports),
        reportLines: num(x.report_lines),
        assignments: num(x.assignments),
        assignmentResources: num(x.assignment_resources),
        resources: num(x.resources),
        completions: num(x.completions),
      },
      note: '报工与工单是真的：生产工单 39,035、报工 290,635 条（明细行 290,531）。'
        + '但现场执行的落地记录是 0：schedule_assignment、schedule_assignment_resource、'
        + 'production_resource、operation_completion_projection 全部 0 行 —— '
        + '活儿干过也报过工，但没有「开始—阶段—结束」的执行段落与占用记录。'
        + '本页的执行段落、占用交接与阶段推进均为办理流程演练。',
    };
  });

  return routes;
}
