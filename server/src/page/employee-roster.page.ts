/**
 * employee-roster.page.ts —— 人员名册真库口径（2026-12-10 Q58）
 *
 * 背景：`client/renderer/src/lib/loginSession.ts` 原来有 28 人写死名册（李伟/王芳/陈静/周敏…），
 * 在 employee 表里 **0 命中** —— 全是编的名字，却决定了登录人、协作群成员与三向交接收件人。
 *
 * 真库实测：
 *   employee        4,030（active 3,460 / left 570），字段 code/name/department_id/status（**没有 role 列**）
 *   department      10 个（LEGACY_DEFAULT_department 3,011 + 制造二科(加工) 235 + 制造四科(全检) 115 + …）
 *   user_role       5 行
 *   user_account    466 行，但 employee_id **全部为 NULL**（0/466 已关联）
 * → 岗位（ROLE-01..25）与员工之间还没有映射，页面不得按岗位编造人员。
 *
 * 端点：GET page/employee-roster?q=&limit=&offset=
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { ROLE_POSITION_MAP } from './role-position-map.js';

export interface EmployeeRosterRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const EMPLOYEE_ROSTER_PAGES: EmployeeRosterRouteDef[] = [
  { path: 'page/employee-roster', method: 'GET', kind: 'query' },
];

interface Row {
  code: string | null;
  name: string | null;
  department: string | null;
  status: string | null;
  positions: Array<{ id: string; code: string | null; name: string | null; department: string | null; kind: string | null }> | null;
}

export function createEmployeeRosterHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/employee-roster', async (input) => {
    // server.ts 的 page 分支传的是 `{query, body, path, params}`（见 http/server.ts:442）。
    // 2026-12-12 F10 调研实测：本端点原来写 `asPageInput(input) as {q,limit,offset}`，
    // 取的是 input 上的裸属性 → 恒 undefined，`?limit=1` 仍返 50 行。改取 `.query`。
    // （131 个 page 模块里仅此 1 处是这种写法，其余 53 处已写 `q.query?.xxx`。）
    const q = (asPageInput(input).query ?? {}) as { q?: string; limit?: string; offset?: string; status?: string };
    const keyword = String(q.q ?? '').trim();
    // 2026-12-12 F11：上限由 200 提到 1000 + 新增 status 过滤。
    // 原状：登录页只能 `limit=200` 取 200 人，而说明文案写「在岗 3,460」——可选范围与文案不符；
    // 且无法只取在职，前端要拉 4,030 再自己筛。默认值仍 50，不传 status 仍返回全部（兼容旧调用）。
    const status = ['active', 'left'].includes(String(q.status ?? '')) ? String(q.status) : '';
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 1000);
    const offset = Math.max(Number(q.offset) || 0, 0);
    const tenantId = currentTenantId();

    const counts = await pool.query<{
      active: string; left: string; total: string; depts: string;
      accounts: string; linked: string; roles: string;
    }>(
      `select
         count(*) filter (where status = 'active')::text            as active,
         count(*) filter (where status = 'left')::text               as left,
         count(*)::text                                             as total,
         (select count(*) from department where tenant_id = $1)::text as depts,
         (select count(*) from user_account where tenant_id = $1)::text as accounts,
         (select count(*) from user_account where tenant_id = $1
            and employee_id is not null)::text                       as linked,
         (select count(*) from user_role where tenant_id = $1)::text  as roles
       from employee where tenant_id = $1`,
      [tenantId],
    );
    const c = counts.rows[0];

    // 部门分布（在岗人数），只取真实部门；LEGACY_DEFAULT_department 是迁移兜底，单独标注。
    const deptRows = await pool.query<{ name: string; active: string }>(
      `select coalesce(d.name, '未分部门') as name,
              count(e.id)::text            as active
         from employee e
         left join department d on d.id = e.department_id
        where e.tenant_id = $1 and e.status = 'active'
        group by 1
        order by count(e.id) desc
        limit 40`,
      [tenantId],
    );

    const list = await pool.query<Row>(
      `select e.code, e.name, coalesce(d.name, '未分部门') as department, e.status,
              coalesce((
                select json_agg(json_build_object(
                         'id', p.id,
                         'code', p.code,
                         'name', p.name,
                         'department', coalesce(pd.name, '未分部门'),
                         'kind', a.assignment_kind)
                       order by (a.assignment_kind = 'primary') desc, a.valid_from)
                  from employment_assignment a
                  join position p on p.id = a.position_id
                  left join department pd on pd.id = p.department_id
                 where a.employee_id = e.id
                   and a.tenant_id = e.tenant_id
                   and (a.valid_to is null or a.valid_to >= current_date)
              ), '[]'::json) as positions
         from employee e
         left join department d on d.id = e.department_id
        where e.tenant_id = $1
          and ($5 = '' or e.status = $5)
          and ($2 = '' or e.name like '%' || $2 || '%' or coalesce(e.code,'') like '%' || $2 || '%')
        order by (e.status = 'active') desc,
                 (coalesce(d.name,'') <> 'LEGACY_DEFAULT_department') desc,
                 d.name, e.name
        limit $3 offset $4`,
      [tenantId, keyword, limit, offset, status],
    );

    return {
      summary: {
        employees: Number(c?.total ?? 0),
        active: Number(c?.active ?? 0),
        left: Number(c?.left ?? 0),
        departments: Number(c?.depts ?? 0),
        accounts: Number(c?.accounts ?? 0),
        linkedAccounts: Number(c?.linked ?? 0),
        roles: Number(c?.roles ?? 0),
        keyword,
        limit,
        offset,
        status,
      },
      departments: deptRows.rows.map((r) => ({name: r.name, active: Number(r.active)})),
      rows: list.rows.map((r) => ({
        code: r.code ?? '',
        name: r.name ?? '',
        department: r.department ?? '未分部门',
        status: r.status ?? '',
        /** P11：本人有效任职（employment_assignment，valid_to 为空或未过期）——登录页岗位下拉只许从这里选 */
        positions: (r.positions ?? []).map((p) => ({
          id: p.id,
          code: p.code ?? '',
          name: p.name ?? '',
          department: p.department ?? '未分部门',
          kind: p.kind ?? '',
          // 岗位→25 角色族唯一来源（role-position-map，O1 定版）；NONE 表示确实没有对应视图
          roleId: ROLE_POSITION_MAP.find((m) => m.positionId === p.id)?.roleId ?? 'NONE',
        })),
      })),
      note: `人员与部门取自 employee / department 真实表（在岗 ${Number(c?.active ?? 0).toLocaleString('zh-CN')} / `
        + `离职 ${Number(c?.left ?? 0).toLocaleString('zh-CN')}）。`
        + '岗位由 employment_assignment 现有数据任职给出，登录页选人后只许选本人在职岗位，不再自由选岗。'
        + '员工主档本身不规范：相当一部分人落在 LEGACY_DEFAULT_department（迁移兜底部门），'
        + '部分姓名把备注写进了姓名字段 —— 这是现有系统原样数据，按部门筛选后再选人。',
    };
  });

  return routes;
}
