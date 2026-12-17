/**
 * improvement-summary.page.ts —— 改进事项页的真实口径（2026-12-11 C5）
 *
 * 页面 /page/improvement-cases 原来整页本地跑（事项编号 GJ-2026-101..107、车次 TR-1022、
 * 责任岗林宁/周敏/王澄、期限 2026-11-02 全是写的），本端点给页面一个可核的真库底。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   improvement_* 九张表**全部 0 行**：
 *     improvement_event、improvement_task、improvement_plan_revision、improvement_measure、
 *     improvement_measure_result、improvement_assignment、improvement_verification、
 *     improvement_metric_comparison、improvement_domain_result_link
 *   被引用的 transport_trip 也是 **0 行** —— 页面里那个「车次 TR-1022 已关闭结果」在真库不存在。
 *
 * 端点：GET page/improvement-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ImprovementSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const IMPROVEMENT_SUMMARY_PAGES: ImprovementSummaryRouteDef[] = [
  { path: 'page/improvement-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createImprovementSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/improvement-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from improvement_event where tenant_id = $1)::text                 as events,
         (select count(*) from improvement_task where tenant_id = $1)::text                  as tasks,
         (select count(*) from improvement_plan_revision where tenant_id = $1)::text          as plan_revisions,
         (select count(*) from improvement_measure where tenant_id = $1)::text               as measures,
         (select count(*) from improvement_measure_result where tenant_id = $1)::text         as measure_results,
         (select count(*) from improvement_assignment where tenant_id = $1)::text            as assignments,
         (select count(*) from improvement_verification where tenant_id = $1)::text           as verifications,
         (select count(*) from improvement_metric_comparison where tenant_id = $1)::text      as metric_comparisons,
         (select count(*) from improvement_domain_result_link where tenant_id = $1)::text     as domain_links,
         (select count(*) from transport_trip where tenant_id = $1)::text                     as transport_trips`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    const s = {
      events: num(x.events),
      tasks: num(x.tasks),
      planRevisions: num(x.plan_revisions),
      measures: num(x.measures),
      measureResults: num(x.measure_results),
      assignments: num(x.assignments),
      verifications: num(x.verifications),
      metricComparisons: num(x.metric_comparisons),
      domainLinks: num(x.domain_links),
      transportTrips: num(x.transport_trips),
    };
    const fmt = (v: number): string => v.toLocaleString('zh-CN');

    return {
      summary: s,
      note: `改进事件 ${fmt(s.events)}、事项 ${fmt(s.tasks)}、计划修订 ${fmt(s.planRevisions)}、`
        + `措施 ${fmt(s.measures)}、措施结果 ${fmt(s.measureResults)}、责任接收 ${fmt(s.assignments)}、`
        + `验证 ${fmt(s.verifications)}、指标对比 ${fmt(s.metricComparisons)}、`
        + `领域结果关联 ${fmt(s.domainLinks)} —— improvement 九张表在现有都没有记录；`
        + `车次台账 transport_trip 也是 ${fmt(s.transportTrips)} 行。`
        + '本页的立案、计划、责任接收、措施、验证与关闭只在本页草稿推进，不落库。',
    };
  });

  return routes;
}
