/**
 * equipment-reality.page.ts —— 设备域真实口径（2026-12-10 Q68 · p029）
 *
 * 为什么建：生产准备缺口页要写「设备现场状态」，原来写死「挤压机 EX-01 已列入 11 月 25 日计划」。
 * 实测：
 *   equipment 102 行、状态全 active
 *   equipment_downtime 0 / equipment_maintenance_event 0 / equipment_maintenance_assignment 0
 *   schedule_assignment 0（没有派工，也就没有「Excel 列入某日计划」这种事）
 * 所以设备只有台账，没有停机、没有保养执行、没有派工占用。
 *
 * 端点：GET page/equipment-reality-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface EquipmentRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const EQUIPMENT_REALITY_PAGES: EquipmentRealityRouteDef[] = [
  { path: 'page/equipment-reality-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

export function createEquipmentRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/equipment-reality-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from equipment where tenant_id = $1)::text                              as devices,
         (select count(*) from equipment where tenant_id = $1 and coalesce(status,'') = 'active')::text as active,
         (select count(*) from equipment_downtime where tenant_id = $1)::text                    as downtime,
         (select count(*) from equipment_maintenance_event where tenant_id = $1)::text            as maint_events,
         (select count(*) from equipment_maintenance_assignment where tenant_id = $1)::text       as maint_assignments,
         (select count(*) from schedule_assignment where tenant_id = $1)::text                    as assignments`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        devices: num(x.devices),
        active: num(x.active),
        downtime: num(x.downtime),
        maintEvents: num(x.maint_events),
        maintAssignments: num(x.maint_assignments),
        assignments: num(x.assignments),
      },
      note: '设备只有台账：equipment 102 行且状态全 active，equipment_downtime / equipment_maintenance_event / '
        + 'equipment_maintenance_assignment / schedule_assignment 都是 0 行 —— 没有停机、没有保养执行、没有派工占用。'
        + '所以「某台设备已列入某日生产计划」这类说法在库里找不到依据。',
    };
  });

  return routes;
}
