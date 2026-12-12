/**
 * role-workbench-summary.page.ts —— 岗位工作台「我的工作」的真值口径（F10）
 *
 * 背景（2026-12-12 F10 调研，见 `04-执行记录/F10-页面字段对齐表.md`）：
 *   `roleHome.tsx` 现在整页吃 `roleViews.json`（视觉稿样例）：25 角色的 tasks/指标卡都是样例。
 *   真库实测：**没有「任务派到岗位/人」的数据** ——
 *     schedule_assignment 0 / schedule_action_assignment 0 / schedule_candidate_assignment 0
 *     improvement_assignment 0 / equipment_maintenance_assignment 0；
 *     production_order 39,035 行但 18 列里没有 owner/assignee/position 字段。
 *   唯一可用真源是 employment_assignment（1,039 行 / 1,026 人 / 51 岗）+ position(80) + department(46)。
 *
 * 所以本端点只做两件事：
 *   ① 给「该角色族下有哪些岗位、真实在岗几人、分布在哪些部门」（真值）；
 *   ② 明确回 `pendingSupported:false` + 派工表实测行数，让页面能诚实写「为什么待办是空」。
 *
 * 端点：GET page/role-workbench-summary?role=ROLE-09
 * 岗位→角色族映射唯一来源：`role-position-map.ts`（由 O1 定版生成，勿手改）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { ROLE_POSITION_MAP } from './role-position-map.js';

export interface RoleWorkbenchRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ROLE_WORKBENCH_PAGES: RoleWorkbenchRouteDef[] = [
  { path: 'page/role-workbench-summary', method: 'GET', kind: 'query' },
];

/** 派工类表——用来向页面证明「待办为空是库内无数据，不是没接」。 */
const PENDING_TABLES = [
  'schedule_assignment',
  'schedule_action_assignment',
  'schedule_candidate_assignment',
  'improvement_assignment',
  'equipment_maintenance_assignment',
] as const;

export function createRoleWorkbenchHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/role-workbench-summary', async (input) => {
    // server.ts 的 page 分支构造的入参是 `{query, body, path, params}`，
    // **query 在 input.query 里**，不是摊平在 input 上。
    // （2026-12-12 实测统计：131 个 page 模块里 53 个写 `q.query?.xxx`（正确），
    //   只有 2 个把 input 当 query 直接取属性 —— `employee-roster` 与 `calendar-reality`；
    //   `employee-roster?limit=1` 实测返回 50 行 / limit=50 即此故。本端点走正确写法，
    //   那 2 个已另立 F18 修。）
    const raw = asPageInput(input) as { query?: Record<string, string> };
    const q = raw.query ?? {};
    const tenantId = currentTenantId();
    const roleId = String(q.role ?? '').trim() || 'ROLE-01';

    const mapped = ROLE_POSITION_MAP.filter((r) => r.roleId === roleId);
    if (mapped.length === 0) {
      // 角色在 25 条里但 80 岗无对应（如 ROLE-06 计划员 / ROLE-16 发货员 / ROLE-21 / ROLE-22 / ROLE-23）
      const known = ROLE_POSITION_MAP.some((r) => r.roleId !== 'NONE');
      return {
        roleId,
        positions: [],
        headcount: 0,
        departments: [],
        positionCount: 0,
        pendingSupported: false,
        pendingRows: {},
        note: known
          ? `角色 ${roleId} 在 80 个真实岗位里没有一一对应岗位（O1 定版：只能从人员/任职侧补）`
          : `未知角色 ${roleId}`,
      };
    }

    const ids = mapped.map((r) => r.positionId);

    const posRows = await pool.query<{
      id: string; code: string | null; name: string | null;
      department: string | null; headcount: string;
    }>(
      `select p.id::text                                        as id,
              p.code,
              p.name,
              coalesce(d.name, '未分部门')                       as department,
              count(distinct a.employee_id)::text                 as headcount
         from position p
         left join department d on d.id = p.department_id
         left join employment_assignment a
                on a.position_id = p.id and a.tenant_id = $1
        where p.id = any($2::uuid[])
        group by p.id, p.code, p.name, d.name`,
      [tenantId, ids],
    );

    const byId = new Map(posRows.rows.map((r) => [r.id, r]));
    const positions = mapped.map((m) => {
      const r = byId.get(m.positionId);
      return {
        code: r?.code ?? m.code,
        name: r?.name ?? m.name,
        department: r?.department ?? '未分部门',
        tier: m.tier,
        headcount: Number(r?.headcount ?? 0),
      };
    }).sort((a, b) => b.headcount - a.headcount || a.code.localeCompare(b.code));

    // 该角色族的真实在岗人数（去重，一人兼多岗只算一次）
    const headRow = await pool.query<{ n: string }>(
      `select count(distinct a.employee_id)::text as n
         from employment_assignment a
        where a.tenant_id = $1 and a.position_id = any($2::uuid[])`,
      [tenantId, ids],
    );

    const deptRows = await pool.query<{ name: string; n: string }>(
      `select coalesce(d.name, '未分部门') as name,
              count(distinct a.employee_id)::text as n
         from employment_assignment a
         join position p on p.id = a.position_id
         left join department d on d.id = p.department_id
        where a.tenant_id = $1 and a.position_id = any($2::uuid[])
        group by 1 order by count(distinct a.employee_id) desc`,
      [tenantId, ids],
    );

    const pendingRows: Record<string, number> = {};
    for (const t of PENDING_TABLES) {
      const r = await pool.query<{ n: string }>(
        `select count(*)::text as n from ${t} where tenant_id = $1`, [tenantId],
      );
      pendingRows[t] = Number(r.rows[0]?.n ?? 0);
    }
    const pendingSupported = Object.values(pendingRows).some((n) => n > 0);

    return {
      roleId,
      positions,
      positionCount: positions.length,
      headcount: Number(headRow.rows[0]?.n ?? 0),
      departments: deptRows.rows.map((r) => ({name: r.name, headcount: Number(r.n)})),
      pendingSupported,
      pendingRows,
      note: pendingSupported
        ? '派工表已有数据，可按岗位接待办'
        : '库内无岗位待办：5 张派工表全 0 行，production_order 无责任岗字段（页面应显示空态，不放假任务）',
    };
  });

  return routes;
}
