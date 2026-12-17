/**
 * dispatch-commitment-reality.page.ts —— 派工承诺与现场开工的真数底（2026-12-11 Q75）
 *
 * 页面原来读 dispatchCommitmentsVisual/dispatchFixtures.ts 里的整套合成案例：
 * 生产单编号 / 一号挤压机 / 实体模具 / 操作人员甲 / 320 千克材料预留 / 现场观察 idle / 责任交接单…
 * 这套案例被 3 个页面引用（派工承诺工作区、现场开工、计划受理）。
 *
 * 真库实测（2026-12-11，mes_shard_01）：
 *   · schedule_assignment / schedule_assignment_resource / schedule_assignment_material = 0 / 0 / 0
 *   · schedule_candidate_assignment / _resource / _material = 0 / 0 / 0
 *   · schedule_action_assignment 0、schedule_change 0、schedule_closure 0、schedule_action_snapshot 0
 *   · inventory_reservation 0、inventory_dimension_reservation 0、inventory_dimension_hold_transfer 0
 *   · operator_qualification 0、physical_observation 0、equipment_qualification_control 0
 *   · 可核对的真实底数：production_order 39,035（全部 draft）、equipment 102、mold 10,924、employee 4,030
 *
 * 结论：没有任何正式派工任务、资源预约、材料预留、现场观察与资格记录 → 派工承诺无处可核，
 * 页面只能给真底数 + 「要核哪些原件」的规则，不许摆合成任务行。
 *
 * 端点：
 *   GET page/dispatch-commitment-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface DispatchCommitmentRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const DISPATCH_COMMITMENT_PAGES: DispatchCommitmentRouteDef[] = [
  { path: 'page/dispatch-commitment-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createDispatchCommitmentHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/dispatch-commitment-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from production_order where tenant_id=$1) production_orders,
         (select count(*)::int from production_order where tenant_id=$1 and status='draft') draft_orders,
         (select count(*)::int from equipment where tenant_id=$1) equipments,
         (select count(*)::int from mold where tenant_id=$1) molds,
         (select count(*)::int from employee where tenant_id=$1) employees,
         (select count(*)::int from schedule_assignment where tenant_id=$1) assignments,
         (select count(*)::int from schedule_assignment_resource where tenant_id=$1) assignment_resources,
         (select count(*)::int from schedule_assignment_material where tenant_id=$1) assignment_materials,
         (select count(*)::int from schedule_candidate_assignment where tenant_id=$1) candidates,
         (select count(*)::int from schedule_action_assignment where tenant_id=$1) action_assignments,
         (select count(*)::int from schedule_change where tenant_id=$1) changes,
         (select count(*)::int from schedule_closure where tenant_id=$1) closures,
         (select count(*)::int from inventory_reservation where tenant_id=$1) reservations,
         (select count(*)::int from operator_qualification where tenant_id=$1) qualifications,
         (select count(*)::int from physical_observation where tenant_id=$1) observations`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const summary = {
      productionOrders: num(c.production_orders),
      equipments: num(c.equipments),
      molds: num(c.molds),
      employees: num(c.employees),
      assignments: num(c.assignments),
      assignmentResources: num(c.assignment_resources),
      assignmentMaterials: num(c.assignment_materials),
      candidates: num(c.candidates),
      actionAssignments: num(c.action_assignments),
      changes: num(c.changes),
      closures: num(c.closures),
      reservations: num(c.reservations),
      qualifications: num(c.qualifications),
      observations: num(c.observations),
    };

    // 有任何一条正式派工/资源分量/材料分量，页面才允许摆出任务行。
    const dispatchAvailable = summary.assignments > 0;
    const reason = dispatchAvailable
      ? '现有数据存在已发布派工任务，可按实际任务核对资源、材料与现场前提。'
      : `现有数据没有已发布派工任务：schedule_assignment ${summary.assignments} 张、任务资源分量 ${summary.assignmentResources} 条、`
        + `任务材料分量 ${summary.assignmentMaterials} 条、候选 ${summary.candidates} 条、动作派工 ${summary.actionAssignments} 条；`
        + `材料预约 ${summary.reservations} 条、人员工序资格 ${summary.qualifications} 条、现场观察 ${summary.observations} 条也都是 0。`
        + `可核对的真实底数：生产单 ${summary.productionOrders.toLocaleString('zh-CN')} 张（${num(c.draft_orders) === summary.productionOrders ? '全部 draft' : `draft ${num(c.draft_orders).toLocaleString('zh-CN')} 张、已发布 ${(summary.productionOrders - num(c.draft_orders)).toLocaleString('zh-CN')} 张`}）、设备 ${summary.equipments} 台、`
        + `模具 ${summary.molds.toLocaleString('zh-CN')} 副、员工 ${summary.employees.toLocaleString('zh-CN')} 人。`
        + '本页只能说明派工承诺要核哪些原件，不展示合成任务。';

    return {
      summary,
      dispatchAvailable,
      reason,
      sourceTables: [
        { table: 'schedule_assignment', rows: summary.assignments },
        { table: 'schedule_assignment_resource', rows: summary.assignmentResources },
        { table: 'schedule_assignment_material', rows: summary.assignmentMaterials },
        { table: 'schedule_candidate_assignment', rows: summary.candidates },
        { table: 'schedule_action_assignment', rows: summary.actionAssignments },
        { table: 'schedule_change', rows: summary.changes },
        { table: 'schedule_closure', rows: summary.closures },
        { table: 'inventory_reservation', rows: summary.reservations },
        { table: 'operator_qualification', rows: summary.qualifications },
        { table: 'physical_observation', rows: summary.observations },
      ],
    };
  });

  return routes;
}
