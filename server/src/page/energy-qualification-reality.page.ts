/**
 * energy-qualification-reality.page.ts —— 设备验收与能源分摊的真数底（2026-12-11 Q76）
 *
 * 两个页面（/page/equipment-qualification、/page/energy-allocation）原来是整套「设计对照」模型：
 *   qualificationModel：8 个验收情形（YR-2026-902…）、维修单/完工单/验收单/恢复单编号、设备 SB-2026-008、
 *     绝缘 2.5 MΩ 等测试值、赵工/陈工/周工三个编造责任人；
 *   allocationModel：3 个分摊情形（FT-2026-1102…）、原分摊运行/来源使用/区间编号、源 60 / 保留 10 / 余 50 / 父 100 子 90…
 *
 * 真库实测（2026-12-11，mes_shard_01）：
 *   · equipment 102 台（全 active）
 *   · equipment_acceptance / _acceptance_test / equipment_commissioning / equipment_downtime = 0
 *   · equipment_maintenance_assignment / _completion / _control / _event / _part_use = 0
 *     → 一次维修、完工、验收、投用都没有
 *   · energy_meter 仅 1 条 LEGACY_DEFAULT 锚点（真电表 0 个）
 *   · energy_boundary_* / energy_allocation_run / _line / _basis / _source_use / _reversal / energy_charge_* 全 0
 *     → 没有边界分解、没有分摊运行、没有用量与费用
 *
 * 端点：
 *   GET page/energy-qualification-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface EnergyQualificationRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ENERGY_QUALIFICATION_PAGES: EnergyQualificationRouteDef[] = [
  { path: 'page/energy-qualification-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createEnergyQualificationHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/energy-qualification-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from equipment where tenant_id=$1) equipments,
         (select count(*)::int from equipment where tenant_id=$1 and status='active') equipments_active,
         (select count(*)::int from equipment_acceptance where tenant_id=$1) acceptances,
         (select count(*)::int from equipment_acceptance_test where tenant_id=$1) acceptance_tests,
         (select count(*)::int from equipment_commissioning where tenant_id=$1) commissionings,
         (select count(*)::int from equipment_maintenance_completion where tenant_id=$1) maintenance_completions,
         (select count(*)::int from equipment_maintenance_event where tenant_id=$1) maintenance_events,
         (select count(*)::int from equipment_downtime where tenant_id=$1) downtimes,
         (select count(*)::int from energy_meter where tenant_id=$1 and code not like 'LEGACY%') meters_real,
         (select count(*)::int from energy_meter where tenant_id=$1) meters_total,
         (select count(*)::int from energy_boundary_revision where tenant_id=$1) boundaries,
         (select count(*)::int from energy_allocation_run where tenant_id=$1) runs,
         (select count(*)::int from energy_allocation_line where tenant_id=$1) lines,
         (select count(*)::int from energy_charge_event where tenant_id=$1) charges`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const summary = {
      equipments: num(c.equipments),
      equipmentsActive: num(c.equipments_active),
      acceptances: num(c.acceptances),
      acceptanceTests: num(c.acceptance_tests),
      commissionings: num(c.commissionings),
      maintenanceCompletions: num(c.maintenance_completions),
      maintenanceEvents: num(c.maintenance_events),
      downtimes: num(c.downtimes),
      metersReal: num(c.meters_real),
      metersTotal: num(c.meters_total),
      boundaries: num(c.boundaries),
      runs: num(c.runs),
      lines: num(c.lines),
      charges: num(c.charges),
    };

    return {
      summary,
      qualificationAvailable: summary.acceptances > 0 || summary.commissionings > 0,
      allocationAvailable: summary.runs > 0,
      qualificationReason: summary.acceptances > 0 || summary.commissionings > 0
        ? '现有数据已有验收/投用记录，可按实际单据办理。'
        : `现有数据没有设备验收与投用记录：equipment_acceptance ${summary.acceptances} 张、验收测试 ${summary.acceptanceTests} 条、`
          + `equipment_commissioning ${summary.commissionings} 张、维修完工 ${summary.maintenanceCompletions} 条、维修事件 ${summary.maintenanceEvents} 条、`
          + `停机 ${summary.downtimes} 条。可核对的是设备台账 ${summary.equipments} 台（在用 ${summary.equipmentsActive} 台）。`
          + '本页的八种情形只作口径对照，不产生验收、恢复或停机记录。',
      allocationReason: summary.runs > 0
        ? '现有数据已有能源分摊运行，可按实际运行核对。'
        : `现有数据没有能源边界与分摊运行：energy_boundary_revision ${summary.boundaries} 条、energy_allocation_run ${summary.runs} 条、`
          + `分摊行 ${summary.lines} 条、能源计费事件 ${summary.charges} 条；真电表 ${summary.metersReal} 个`
          + `（energy_meter 仅 ${summary.metersTotal} 条 LEGACY 锚点）。`
          + '本页的三种情形只作口径对照，不产生边界、用量或费用记录。',
      sourceTables: [
        { table: 'equipment', rows: summary.equipments },
        { table: 'equipment_acceptance', rows: summary.acceptances },
        { table: 'equipment_commissioning', rows: summary.commissionings },
        { table: 'equipment_maintenance_completion', rows: summary.maintenanceCompletions },
        { table: 'energy_meter（排除 LEGACY 锚点）', rows: summary.metersReal },
        { table: 'energy_boundary_revision', rows: summary.boundaries },
        { table: 'energy_allocation_run', rows: summary.runs },
        { table: 'energy_allocation_line', rows: summary.lines },
        { table: 'energy_charge_event', rows: summary.charges },
      ],
    };
  });

  return routes;
}
