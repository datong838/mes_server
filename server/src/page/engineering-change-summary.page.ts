/**
 * engineering-change-summary.page.ts —— 工程变更真实口径（2026-12-10 Q37）
 *
 * 工程变更页（规格 R7→R8 / 工艺路线 R11→R12 的替代与适用范围）0 请求：
 * 变更计划、变更目标、依赖、独立批准与回执全来自 changeModel.ts +
 * approvedPlanFixture.json + 页面内 DEMO- 常量（13 处）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   无：engineering_change_plan 0、engineering_change_target 0、
 *       engineering_bundle_conversion 0、order_change_request 0
 *   → **一次工程变更都没有发起过**（不是「变更很少」，是 0 条）。
 *   有（可被变更的底数）：product_spec 10,473、route_revision 16,661、route_step 16,493。
 *
 * 端点：GET page/engineering-change-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface EngineeringChangeSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ENGINEERING_CHANGE_SUMMARY_PAGES: EngineeringChangeSummaryRouteDef[] = [
  { path: 'page/engineering-change-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createEngineeringChangeSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/engineering-change-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from engineering_change_plan where tenant_id = $1)::text        as change_plans,
         (select count(*) from engineering_change_target where tenant_id = $1)::text      as change_targets,
         (select count(*) from engineering_bundle_conversion where tenant_id = $1)::text  as bundle_conversions,
         (select count(*) from order_change_request where tenant_id = $1)::text           as order_changes,
         (select count(*) from product_spec where tenant_id = $1)::text                   as specs,
         (select count(*) from product_spec_revision where tenant_id = $1)::text           as spec_revisions,
         (select count(*) from approval_instance where tenant_id = $1)::text               as approval_instances,
         (select count(*) from approval_instance where tenant_id = $1
            and coalesce(workflow_code,'') not like 'LEGACY%')::text                       as approval_business,
         (select count(*) from route_revision where tenant_id = $1)::text                 as route_revisions,
         (select count(*) from route_step where tenant_id = $1)::text                     as route_steps`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        changePlans: num(x.change_plans),
        changeTargets: num(x.change_targets),
        bundleConversions: num(x.bundle_conversions),
        orderChanges: num(x.order_changes),
        specs: num(x.specs),
        specRevisions: num(x.spec_revisions),
        approvalInstances: num(x.approval_instances),
        approvalBusiness: num(x.approval_business),
        routeRevisions: num(x.route_revisions),
        routeSteps: num(x.route_steps),
      },
      // 底数一律取本次查询的读数，不写死（2026-12-12 W2：路线粒度重构后 16,661 → 1,386 条路线）
      note: '工程变更动作是 0：engineering_change_plan、engineering_change_target、'
        + 'engineering_bundle_conversion、order_change_request 全部 0 行 —— 一次变更都没有发起过。'
        + `可被变更的底数是真的：产品规格 ${num(x.specs).toLocaleString('zh-CN')} 条、`
        + `工艺路线版本 ${num(x.route_revisions).toLocaleString('zh-CN')} 个、`
        + `工序 ${num(x.route_steps).toLocaleString('zh-CN')} 条。`
        + `产品规格版本记录 ${num(x.spec_revisions).toLocaleString('zh-CN')} 行也是真的；`
        + '审批实例只有迁移占位行，业务审批 0 条。'
        + '本页不展示 R7→R8 替代、依赖闭包与独立批准：库里没有这些记录。',
    };
  });

  return routes;
}
