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
import { pageFail, str } from './page-support.js';

export interface OrgCatalogRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'query' | 'command';
}

export const ORG_CATALOG_PAGES: OrgCatalogRouteDef[] = [
  { path: 'page/org-catalog', method: 'GET', kind: 'query' },
  // F27 ⑤：岗位在线维护（新增/编辑）——「需要的时候在线加，不用新开发」
  { path: 'page/org-catalog/position', method: 'POST', kind: 'command' },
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
  group_code: string | null;
  base_salary: string | null;
  standard_minutes: string | null;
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

    // F26/P2：site 真表（1 家）——「工厂」下拉的唯一来源，替代前端写死的一/二/三号工厂
    const siteRows = await pool.query<{ code: string; name: string; status: string }>(
      `select coalesce(code,'') code, coalesce(name,'') name, coalesce(status,'') status
         from site where tenant_id = $1 order by code`, [tenantId]);

    const posRows = await pool.query<PosRow>(
      `select p.id, p.code, p.name, d.name as department_name, p.status, p.group_code,
              p.base_salary::text, p.standard_minutes::text,
              (select count(distinct a.employee_id) from employment_assignment a
                 join employee e on e.id = a.employee_id and e.status = 'active'
                where a.position_id = p.id)::text as headcount
         from position p
         left join department d on d.id = p.department_id
        where p.tenant_id = $1
        order by (coalesce(d.name,'') <> $2) desc, d.name nulls last, p.code`,
      [tenantId, LEGACY_DEPT],
    );

    const roleOf = new Map(ROLE_POSITION_MAP.map((r) => [r.positionId, r.roleId]));

    // F27 ③：扩档口径 —— 14 组分组目录（group_code）；档案岗带 pubJobStation 属性；
    // 3 个「不一定存在」的岗标 pendingConfirm（按用户定调：以实际为准，不删行）。
    const PENDING_CONFIRM = new Set(['总经理', '董事长', '行政部经理']);
    const GROUP_NAMES: Record<string, string> = {
      sales: '销售/客服', tech: '技术', quality: '质量', production: '生产管理',
      foreman: '班组长', operator: '操作工', mold: '模具', purchasing: '采购',
      warehouse: '仓管', finance: '财务', management: '公司管理', hr: '人事',
      statistics: '统计', logistics: '后勤',
    };
    const positions = posRows.rows.map((p) => {
      const roleId = roleOf.get(p.id) ?? 'NONE';
      const groupCode = p.group_code ?? null;
      return {
        id: p.id,
        code: p.code ?? '',
        name: p.name ?? '',
        department: p.department_name ?? '未分部门',
        status: p.status ?? '',
        group: groupCode,
        groupName: groupCode ? (GROUP_NAMES[groupCode] ?? groupCode) : null,
        /** 档案属性（pubJobStation 迁来的 base_salary/standard_minutes，一线岗为 null = 无档案数据） */
        baseSalary: p.base_salary === null ? null : Number(p.base_salary),
        standardMinutes: p.standard_minutes === null ? null : Number(p.standard_minutes),
        hasCatalog: p.base_salary !== null || p.standard_minutes !== null,
        pendingConfirm: PENDING_CONFIRM.has(p.name ?? ''),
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
      sites: siteRows.rows.map((x) => ({ code: x.code, name: x.name, status: x.status })),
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
        groups: [...new Set(positions.map((p) => p.group).filter(Boolean))].length,
        shopFloorPositions: positions.filter((p) => p.department === '车间工种').length,
      },
      note: '部门 / 岗位 / 在岗人数全部取自 department、position、employment_assignment 真表；'
        + 'position.status 80/80 全为 draft，故不按状态过滤（按 active 筛会得 0 条）。'
        + '岗位→角色族映射来自 role-position-map.ts（O1 定版）。'
        + 'F27：40 个一线岗位归位 0299 车间工种（group_code=14 组目录）；'
        + 'hasCatalog=false 表示现有数据 pubJobStation 无该岗档案（一线工种），如实标注；'
        + '总经理/董事长/行政部经理标 pendingConfirm（用户定调：以实际为准，不删行）。'
        + 'LEGACY_DEFAULT_department 是迁移兜底部门（3,011 人落在这里），页面须如实标注。',
    };
  });

  // ---------- F27 ⑤：岗位在线维护（POST page/org-catalog/position） ----------

  const GROUP_CODES = new Set(['sales','tech','quality','production','foreman','operator','mold','purchasing','warehouse','finance','management','hr','statistics','logistics']);
  routes.set('POST page/org-catalog/position', async (input: unknown) => {
    const tenantId = currentTenantId();
    /** 写审计：position_audit_log（无环表，0014）。
     * 911 的 audit_event/audit_event_data 是环形外键（实测任何顺序均不可写、自建库 0 行），
     * 不修 911 schema，另立审计表——见 0014 迁移注释。 */
    const writeAudit = async (entityId: string, action: string, changes: unknown): Promise<void> => {
      await pool.query(
        'insert into position_audit_log (tenant_id, entity_id, action, changes) values ($1,$2,$3,$4)',
        [tenantId, entityId, action, JSON.stringify(changes)],
      );
    };
    const b = ((): Record<string, unknown> => {
      const i = input as { body?: unknown } | { json?: unknown };
      const raw = (i && typeof i === 'object' && ('body' in i || 'json' in i)) ? ((i as { body?: unknown }).body ?? (i as { json?: unknown }).json) : input;
      return (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    })();
    const action = str(b.action) ?? '';
    const id = str(b.id) ?? '';
    const name = str(b.name) ?? '';
    const departmentCode = str(b.departmentCode) ?? '';
    const group = str(b.group) ?? '';
    const status = str(b.status) ?? '';

    if (action !== 'create' && action !== 'update') {
      throw pageFail('INVALID_INPUT', 'action 必须是 create 或 update', 400);
    }
    if (action === 'create' && !name.trim()) throw pageFail('INVALID_INPUT', '新增岗位需要 name', 400);
    if (group && !GROUP_CODES.has(group)) {
      throw pageFail('INVALID_INPUT', `group 必须是 14 组之一：${[...GROUP_CODES].join('/')}`, 400);
    }
    // position_ck4 限定 status ∈ draft/active/retired（停用语义 = retired，对齐既有约束，不加新值）
    if (status && !['active', 'draft', 'retired'].includes(status)) {
      throw pageFail('INVALID_INPUT', 'status 只能是 active/draft/retired（停用=retired）', 400);
    }

    if (action === 'create') {
      if (departmentCode) {
        const d = await pool.query('select id from department where tenant_id=$1 and code=$2', [tenantId, departmentCode]);
        if (d.rowCount === 0) throw pageFail('NOT_FOUND', `部门码不存在：${departmentCode}`, 404);
      }
      const dup = await pool.query('select id from position where tenant_id=$1 and name=$2', [tenantId, name]);
      if ((dup.rowCount ?? 0) > 0) throw pageFail('DUPLICATE', `同名岗位已存在：${name}`, 409);
      const { randomUUID } = await import('node:crypto');
      const newId = randomUUID();
      const deptId = departmentCode
        ? (await pool.query<{ id: string }>('select id from department where tenant_id=$1 and code=$2', [tenantId, departmentCode])).rows[0].id
        : (await pool.query<{ id: string }>("select id from department where tenant_id=$1 and code='0299'", [tenantId])).rows[0].id;
      await pool.query(
        `insert into position (id, tenant_id, created_at, updated_at, row_version, code, revision_no, name, department_id, status, group_code)
         values ($1,$2,now(),now(),1,$3,1,$4,$5,$6,$7)`,
        [newId, tenantId, `POS-${name}`, name, deptId, status || 'active', group || null],
      );
      await writeAudit(newId, 'create', { name, departmentCode, group, status: status || 'active' });
      return { ok: true, id: newId, name, group: group || null };
    }

    // update：支持 id（uuid）或 byName（按岗位名定位——页面单输入框场景）
    let targetId = id;
    if (!targetId && name) {
      const byName = await pool.query<{ id: string }>('select id from position where tenant_id=$1 and name=$2', [tenantId, name]);
      if (byName.rowCount === 0) throw pageFail('NOT_FOUND', `岗位不存在（按名查）：${name}`, 404);
      if ((byName.rowCount ?? 0) > 1) throw pageFail('AMBIGUOUS', `同名岗位 ${name} 有 ${byName.rowCount} 个，请用 id`, 409);
      targetId = byName.rows[0].id;
    }
    if (!targetId) throw pageFail('INVALID_INPUT', 'update 需要 id 或 name', 400);
    const cur = await pool.query<{ name: string; group_code: string | null; status: string | null; department_id: string }>(
      'select name, group_code, status, department_id from position where tenant_id=$1 and id=$2', [tenantId, targetId]);
    if (cur.rowCount === 0) throw pageFail('NOT_FOUND', `岗位不存在：${targetId}`, 404);
    const before = cur.rows[0];
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const sets: string[] = [];
    const vals: unknown[] = [];
    const n = () => `$${vals.length + 1}`;
    if (name && name !== before.name) { sets.push(`name=${n()}`); vals.push(name); changes.name = { from: before.name, to: name }; }
    if (group && group !== (before.group_code ?? '')) { sets.push(`group_code=${n()}`); vals.push(group); changes.group = { from: before.group_code, to: group }; }
    if (status && status !== (before.status ?? '')) { sets.push(`status=${n()}`); vals.push(status); changes.status = { from: before.status, to: status }; }
    if (departmentCode) {
      const d = await pool.query<{ id: string }>('select id from department where tenant_id=$1 and code=$2', [tenantId, departmentCode]);
      if (d.rowCount === 0) throw pageFail('NOT_FOUND', `部门码不存在：${departmentCode}`, 404);
      if (d.rows[0].id !== before.department_id) { sets.push(`department_id=${n()}`); vals.push(d.rows[0].id); changes.department = { from: before.department_id, to: departmentCode }; }
    }
    if (!sets.length) return { ok: true, id: targetId, changed: false, note: '无变化' };
    // tenantId/id 的占位符续在 vals 之后（sets 里的编号已用掉前 N 个）
    await pool.query(
      `update position set ${sets.join(', ')}, updated_at=now(), row_version=row_version+1 where tenant_id=$${vals.length + 1} and id=$${vals.length + 2}`,
      [...vals, tenantId, targetId],
    );
    await writeAudit(targetId, 'update', changes);
    return { ok: true, id: targetId, changed: true, changes };
  });

  return routes;
}
