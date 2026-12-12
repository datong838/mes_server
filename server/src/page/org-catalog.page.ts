/**
 * org-catalog.page.ts —— 组织目录（部门 46 / 岗位 80 / 岗位→角色族）· F11
 *
 * 为什么建：登录页 `#/page/session-preview` 的「岗位」下拉原来吃设计稿 `roleViews.json` 的 25 个
 * **设计角色**（计划员 / 操作工 / 销售业务员…），而该厂 `position` 表里根本没有「计划员」这个岗位
 * （80 岗实测：无计划 / 调度 / 发货 / 物流 / 维修 / 设备 / 能源 / 文控）。用户选「计划员」进工作台
 * 看到「本岗在 80 个真实岗位里无对应岗位」，等于让他在不存在的岗位上做选择。
 *
 * 口径（全部现场查库，不读前端 JSON）：
 *   · `department` 46 条（含 `LEGACY_DEFAULT_department` 兜底，标 isLegacy 让页面能说明）
 *   · `position` 80 条（39 REAL 挂真部门 / 41 LEG 挂兜底部门；**status 80/80 全 draft**，
 *     所以不按 status 过滤 —— 见 O1 定版）
 *   · 在岗人数 = `employment_assignment` count(distinct employee_id)（1,039 行 / 1,026 人 / 51 岗）
 *   · 岗位→角色族映射唯一来源 `role-position-map.ts`（O1 生成，勿手改）
 *
 * 端点：GET page/org-catalog
 *
 * 前端用法：下拉按部门分组列真实岗位；选中后写 login.role = 该岗映射到的 ROLE-xx
 * （工作台仍按 25 角色族出视图），login.roleName = 真实岗位名（顶栏显示真岗位）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { currentTenantId } from '../http/request-context.js';
import { ROLE_POSITION_MAP } from './role-position-map.js';

export interface OrgCatalogRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ORG_CATALOG_PAGES: OrgCatalogRouteDef[] = [
  { path: 'page/org-catalog', method: 'GET', kind: 'query' },
];

const LEGACY_DEPT = 'LEGACY_DEFAULT_department';

interface DeptRow {
  id: string;
  code: string | null;
  name: string | null;
  parent_name: string | null;
  headcount: string;
}

interface PosRow {
  id: string;
  code: string | null;
  name: string | null;
  department_name: string | null;
  status: string | null;
  headcount: string;
}

export function createOrgCatalogHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/org-catalog', async () => {
    const tenantId = currentTenantId();

    const deptRows = await pool.query<DeptRow>(
      `select d.id, d.code, d.name, par.name as parent_name,
              (select count(*) from employee e
                where e.department_id = d.id and e.status = 'active')::text as headcount
         from department d
         left join department par on par.id = d.parent_id
        where d.tenant_id = $1
        order by (coalesce(d.name,'') <> $2) desc, d.code nulls last, d.name`,
      [tenantId, LEGACY_DEPT],
    );

    const posRows = await pool.query<PosRow>(
      `select p.id, p.code, p.name, d.name as department_name, p.status,
              (select count(distinct a.employee_id) from employment_assignment a
                where a.position_id = p.id)::text as headcount
         from position p
         left join department d on d.id = p.department_id
        where p.tenant_id = $1
        order by (coalesce(d.name,'') <> $2) desc, d.name nulls last, p.code`,
      [tenantId, LEGACY_DEPT],
    );

    const roleOf = new Map(ROLE_POSITION_MAP.map((r) => [r.positionId, r.roleId]));

    const positions = posRows.rows.map((p) => {
      const roleId = roleOf.get(p.id) ?? 'NONE';
      return {
        code: p.code ?? '',
        name: p.name ?? '',
        department: p.department_name ?? '未分部门',
        status: p.status ?? '',
        headcount: Number(p.headcount),
        roleId,
        /** 该岗有无对应角色族视图（NONE = 25 角色里确实没有对得上的，页面如实标注，不兜底） */
        roleMapped: roleId !== 'NONE',
      };
    });

    const departments = deptRows.rows.map((d) => ({
      code: d.code ?? '',
      name: d.name ?? '未分部门',
      parentName: d.parent_name ?? null,
      headcount: Number(d.headcount),
      isLegacy: (d.name ?? '') === LEGACY_DEPT,
    }));

    // 角色族汇总（25 角色里有几个真有岗位）
    const roleAgg = new Map<string, { positionCount: number; headcount: number }>();
    for (const p of positions) {
      if (p.roleId === 'NONE') continue;
      const cur = roleAgg.get(p.roleId) ?? { positionCount: 0, headcount: 0 };
      cur.positionCount += 1;
      cur.headcount += p.headcount;
      roleAgg.set(p.roleId, cur);
    }

    return {
      departments,
      positions,
      roles: [...roleAgg.entries()]
        .map(([id, v]) => ({ id, positionCount: v.positionCount, headcount: v.headcount }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      summary: {
        departments: departments.length,
        positions: positions.length,
        rolesCovered: roleAgg.size,
        unmappedPositions: positions.filter((p) => p.roleId === 'NONE').length,
        positionsWithStaff: positions.filter((p) => p.headcount > 0).length,
      },
      note: '部门 / 岗位 / 在岗人数全部取自 department、position、employment_assignment 真表；'
        + 'position.status 80/80 全为 draft，故不按状态过滤（按 active 筛会得 0 条）。'
        + '岗位→角色族映射来自 role-position-map.ts（O1 定版）。'
        + 'LEGACY_DEFAULT_department 是迁移兜底部门（3,011 人落在这里），页面须如实标注。',
    };
  });

  return routes;
}
