/**
 * schedule-reality.page.ts —— 排产域真实口径（2026-12-10 Q68 · p048）
 *
 * 为什么建：排程候选方案页原来写死候选 A（挤压机 EX-01 / 2026-11-27 / 100 支）、
 * 候选 B（EX-02 / 2026-11-28 / 模具 MJ-2026-031），生产单 SC-2026-101。
 * 实测：
 *   schedule_candidate_assignment 0 / schedule_candidate_resource 0 / schedule_candidate_material 0
 *   schedule_assignment 0 / schedule_action_assignment 0 / schedule_change 0 / schedule_closure 0
 * → 一次排产、一个候选方案、一条派工都没有。
 *
 * 端点：GET page/schedule-reality-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ScheduleRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SCHEDULE_REALITY_PAGES: ScheduleRealityRouteDef[] = [
  { path: 'page/schedule-reality-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

export function createScheduleRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/schedule-reality-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from schedule_candidate_assignment where tenant_id = $1)::text as candidates,
         (select count(*) from schedule_candidate_resource where tenant_id = $1)::text    as candidate_resources,
         (select count(*) from schedule_candidate_material where tenant_id = $1)::text    as candidate_materials,
         (select count(*) from schedule_assignment where tenant_id = $1)::text            as assignments,
         (select count(*) from schedule_action_assignment where tenant_id = $1)::text     as action_assignments,
         (select count(*) from schedule_change where tenant_id = $1)::text                as changes,
         (select count(*) from schedule_closure where tenant_id = $1)::text               as closures,
         (select count(*) from equipment where tenant_id = $1)::text                      as devices`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        candidates: num(x.candidates),
        candidateResources: num(x.candidate_resources),
        candidateMaterials: num(x.candidate_materials),
        assignments: num(x.assignments),
        actionAssignments: num(x.action_assignments),
        changes: num(x.changes),
        closures: num(x.closures),
        devices: num(x.devices),
      },
      note: '排产相关表全是 0：候选方案（assignment/resource/material）、正式派工、动作派工、变更、关闭 —— '
        + '一次排产都没跑过。设备台账有 102 台，但没有一张生产单被排进过时段。'
        + '所以页面不得展示编造的候选方案、设备占用时段与派工数量。',
    };
  });

  return routes;
}
