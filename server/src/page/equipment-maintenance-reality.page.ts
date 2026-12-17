/**
 * equipment-maintenance-reality.page.ts —— 设备维修真数底（2026-12-11 Q90）
 *
 * 页面 /page/equipment-maintenance（equipmentMaintenanceVisual）原来 0 次 fetch：
 *   · maintenanceModel.ts 的 tasks 是 8 条编造维修工单（WX-2026-801~808），
 *     make() 给每条填死故障描述、报障时刻 2026-10-26T09:10+08:00、措施、用料 40kg、
 *     原保管 100kg、限制记录 HOLD-2026-SAFETY-08；
 *   · roles 四个人名（李师傅 / 周工 / 陈工 / 赵工），Workspace 里还有张师傅、维修员周敏、仓储林安；
 *   · 摘要写死「停机 4.5 h / 领料 0 行」、经营日 2026-10-26、领料 LL-2026-100。
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   maintenance_order          1 行，且是 LEGACY_DEFAULT_maintenance_order（status=open）
 *   equipment_maintenance_event / control / completion / assignment   0
 *   equipment_downtime 0、equipment_operation 0、mold_maintenance 0、maintenance_part 0
 *   equipment 102 台（code=001/002/1001…，kind=press，status=active）—— 设备是真的，维修工单不是。
 *
 * 端点：
 *   GET page/equipment-maintenance-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface EquipmentMaintenanceRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const EQUIPMENT_MAINTENANCE_REALITY_PAGES: EquipmentMaintenanceRealityRouteDef[] = [
  { path: 'page/equipment-maintenance-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createEquipmentMaintenanceRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/equipment-maintenance-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from maintenance_order where tenant_id=$1) orders,
         (select count(*)::int from maintenance_order
            where tenant_id=$1 and order_no not like 'LEGACY!_DEFAULT!_%' escape '!') orders_real,
         (select count(*)::int from equipment_maintenance_event where tenant_id=$1) events,
         (select count(*)::int from equipment_maintenance_control where tenant_id=$1) controls,
         (select count(*)::int from equipment_maintenance_completion where tenant_id=$1) completions,
         (select count(*)::int from equipment_maintenance_assignment where tenant_id=$1) assignments,
         (select count(*)::int from equipment_maintenance_part_use where tenant_id=$1) part_uses,
         (select count(*)::int from equipment_downtime where tenant_id=$1) downtimes,
         (select count(*)::int from equipment_operation where tenant_id=$1) operations,
         (select count(*)::int from mold_maintenance where tenant_id=$1) mold_orders,
         (select count(*)::int from maintenance_part where tenant_id=$1) parts,
         (select count(*)::int from equipment where tenant_id=$1
            and code not like 'LEGACY!_DEFAULT%' escape '!') equipments`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};
    const ordersReal = num(c.orders_real);

    const orders = await pool.query(
      `select o.order_no, o.status, o.failure_code, o.reported_at,
              e.code as equipment_code, e.name as equipment_name
         from maintenance_order o
         left join equipment e on e.id = o.equipment_id and e.tenant_id = o.tenant_id
        where o.tenant_id = $1
          and o.order_no not like 'LEGACY!_DEFAULT!_%' escape '!'
        order by o.reported_at desc nulls last
        limit 20`,
      [tenantId],
    );

    const equipments = await pool.query(
      `select code, name, equipment_kind, status
         from equipment
        where tenant_id = $1
          and code not like 'LEGACY!_DEFAULT%' escape '!'
        order by code
        limit 12`,
      [tenantId],
    );

    return {
      summary: {
        orders: num(c.orders),
        ordersReal,
        events: num(c.events),
        controls: num(c.controls),
        completions: num(c.completions),
        assignments: num(c.assignments),
        partUses: num(c.part_uses),
        downtimes: num(c.downtimes),
        operations: num(c.operations),
        moldOrders: num(c.mold_orders),
        parts: num(c.parts),
        equipments: num(c.equipments),
      },
      orders: orders.rows.map((r) => ({
        orderNo: r.order_no ?? '',
        status: r.status ?? '',
        failureCode: r.failure_code ?? '',
        reportedAt: r.reported_at ? new Date(r.reported_at).toISOString() : '',
        equipmentCode: r.equipment_code ?? '',
        equipmentName: r.equipment_name ?? '',
      })),
      equipments: equipments.rows.map((r) => ({
        code: r.code ?? '',
        name: r.name ?? '',
        kind: r.equipment_kind ?? '',
        status: r.status ?? '',
      })),
      available: ordersReal > 0,
      reason: ordersReal > 0
        ? `现有数据有 ${ordersReal} 张维修工单，可按实际工单办理报障、承责与完工。`
        : `现有数据没有有效维修工单：maintenance_order 共 ${num(c.orders)} 行且全部是 LEGACY_DEFAULT 占位；`
          + `equipment_maintenance_event ${num(c.events)}、control ${num(c.controls)}、`
          + `completion ${num(c.completions)}、assignment ${num(c.assignments)}、`
          + `part_use ${num(c.part_uses)}、equipment_downtime ${num(c.downtimes)} —— `
          + '没有原工单就没有可办理的报障、承责与完工。',
      note: `现有数据设备 ${num(c.equipments)} 台是真实主数据（设备编号与状态可核），`
        + '但维修侧八张表全空或仅占位；本页不预置任何本地维修案例，也不按写死的停机时长与领料量推算。',
    };
  });

  return routes;
}
