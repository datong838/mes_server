/**
 * equipment-care-reality.page.ts —— 设备能力与预防维护准备的真数底（2026-12-11 Q91）
 *
 * 页面 /page/equipment（equipmentCareVisual）原来 0 次 fetch：
 *   · equipmentCareModel.ts 的 tasks 是 6 条编造准备任务（SB-2026-701~706），
 *     makeTask() 给每条填死 name='时效炉'、capacity/workCapacity='6'、holdCapacity='2'、
 *     from/until=2026-10-27T08:00~16:00+08:00、actualAt=2026-10-26T13:00、
 *     activeHold='ZH-2026-008'、baseline EQ-2026-70x / DEF-2026-04；
 *   · roles 三个人名（林工 / 周工 / 王工），Workspace 里还有陈工、周敏、林安。
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   production_resource 0、resource_capacity_revision 0、resource_calendar_revision 0、
 *   resource_capacity_pool 0、resource_live_hold 0、resource_actual_state 0、
 *   equipment_qualification_control 0、equipment_qualification_event 0、
 *   equipment_commissioning 0、equipment_acceptance 0
 *   equipment 101 台（排除 LEGACY 占位；code=001/002/1001…/JD01/XD-02…，
 *   kind 全 press、status 全 active、capacity_per_hour 全 NULL、name 等于 code）
 *   —— 设备在台账里存在，但资源化、容量、日历、资格、投用、验收一条都没有。
 *
 * 端点：
 *   GET page/equipment-care-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface EquipmentCareRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const EQUIPMENT_CARE_REALITY_PAGES: EquipmentCareRealityRouteDef[] = [
  { path: 'page/equipment-care-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createEquipmentCareRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/equipment-care-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from equipment
            where tenant_id=$1 and code not like 'LEGACY!_DEFAULT%' escape '!') equipments,
         (select count(*)::int from equipment
            where tenant_id=$1 and code not like 'LEGACY!_DEFAULT%' escape '!'
              and capacity_per_hour is not null) equipments_with_capacity,
         (select count(*)::int from production_resource where tenant_id=$1) resources,
         (select count(*)::int from resource_capacity_revision where tenant_id=$1) capacity_revisions,
         (select count(*)::int from resource_calendar_revision where tenant_id=$1) calendar_revisions,
         (select count(*)::int from resource_capacity_pool where tenant_id=$1) capacity_pools,
         (select count(*)::int from resource_live_hold where tenant_id=$1) live_holds,
         (select count(*)::int from resource_actual_state where tenant_id=$1) actual_states,
         (select count(*)::int from equipment_qualification_control where tenant_id=$1) qualification_controls,
         (select count(*)::int from equipment_qualification_event where tenant_id=$1) qualification_events,
         (select count(*)::int from equipment_commissioning where tenant_id=$1) commissionings,
         (select count(*)::int from equipment_acceptance where tenant_id=$1) acceptances`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const equipments = await pool.query(
      `select code, name, equipment_kind, status, capacity_per_hour
         from equipment
        where tenant_id = $1
          and code not like 'LEGACY!_DEFAULT%' escape '!'
        order by code
        limit 12`,
      [tenantId],
    );

    const resources = num(c.resources);
    const prepared = resources + num(c.capacity_revisions) + num(c.calendar_revisions)
      + num(c.qualification_controls) + num(c.commissionings);

    return {
      summary: {
        equipments: num(c.equipments),
        equipmentsWithCapacity: num(c.equipments_with_capacity),
        resources,
        capacityRevisions: num(c.capacity_revisions),
        calendarRevisions: num(c.calendar_revisions),
        capacityPools: num(c.capacity_pools),
        liveHolds: num(c.live_holds),
        actualStates: num(c.actual_states),
        qualificationControls: num(c.qualification_controls),
        qualificationEvents: num(c.qualification_events),
        commissionings: num(c.commissionings),
        acceptances: num(c.acceptances),
      },
      equipments: equipments.rows.map((r) => ({
        code: r.code ?? '',
        name: r.name ?? '',
        kind: r.equipment_kind ?? '',
        status: r.status ?? '',
        capacityPerHour: r.capacity_per_hour === null ? null : String(r.capacity_per_hour),
      })),
      available: prepared > 0,
      reason: prepared > 0
        ? `现有数据已有 ${resources} 个生产资源与 ${num(c.capacity_revisions)} 个容量版、`
          + `${num(c.calendar_revisions)} 个日历版，可按实际记录办理设备准备。`
        : `现有数据没有设备准备记录：production_resource ${resources}、`
          + `resource_capacity_revision ${num(c.capacity_revisions)}、`
          + `resource_calendar_revision ${num(c.calendar_revisions)}、`
          + `resource_capacity_pool ${num(c.capacity_pools)}、resource_live_hold ${num(c.live_holds)}、`
          + `resource_actual_state ${num(c.actual_states)}、`
          + `equipment_qualification_control ${num(c.qualification_controls)}、`
          + `equipment_commissioning ${num(c.commissionings)}、equipment_acceptance ${num(c.acceptances)} —— `
          + '没有资源化、容量、日历、资格、投用与验收原记录，就没有可办理的准备任务。',
      note: `现有设备台账 ${num(c.equipments)} 台是真实主数据（编号与状态可核），`
        + `其中 capacity_per_hour 有值 ${num(c.equipments_with_capacity)} 台 —— 产能字段全空，`
        + '本页不填任何每小时产能或料框位数量；任务列表为空，只核对准备流程口径。',
    };
  });

  return routes;
}
