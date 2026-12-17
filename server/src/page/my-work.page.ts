/**
 * my-work.page.ts —— 「我的工作」按人按岗真值端点（P11，2026-12-13 用户令）
 *
 * 背景：`roleHome.tsx` 原来整页按 25 个设计角色出视图，AI 提示词是剧本（120 支/84 支/96 支），
 * 与登录人无关；在岗人数还把离职算进去（ROLE-09：948，实际 active 393）。
 * 用户定调：我的工作必须等于「登录人 × 他真实的岗位 × 他真实的活」，否则上线后做了别人的工作。
 *
 * 本端点只做「按人聚合」，全部真源：
 *   employee / employment_assignment / position / department
 *   labor_entry(employee_id) × production_report(business_date)   → 报工笔数、出勤天数
 *   records_data kind=statWorkerDaily（workerName + processes[].minutes）→ 工时、工序分布
 *   派工类 5 张表（schedule_assignment 等）→ 待办是否有真源
 *
 * 明确不做：不从他人数据推断本人任务；无派工就返回 supported=false（页面写空态与原因）。
 *
 * 端点：GET page/my-work?employeeCode=141012006（或 employeeId=uuid；缺省取请求上下文登录人）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { ROLE_POSITION_MAP } from './role-position-map.js';
import { getMyTodoView } from '../collaboration/views.js';

export interface MyWorkRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MY_WORK_PAGES: MyWorkRouteDef[] = [
  { path: 'page/my-work', method: 'GET', kind: 'query' },
];

/** 派工类表——用来向页面证明「待办为空是库内无数据，不是没接」。与 F10 口径一致。 */
const PENDING_TABLES = [
  'schedule_assignment',
  'schedule_action_assignment',
  'schedule_candidate_assignment',
  'improvement_assignment',
  'equipment_maintenance_assignment',
] as const;

const LEGACY_DEPT = 'LEGACY_DEFAULT_department';
const WINDOW_DAYS = 90;

export function createMyWorkHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/my-work', async (input) => {
    const raw = asPageInput(input) as { query?: Record<string, string> };
    const q = raw.query ?? {};
    const tenantId = currentTenantId();
    const code = String(q.employeeCode ?? '').trim();
    const idOrName = String(q.employeeId ?? '').trim();

    if (!code && !idOrName) {
      return {
        employee: null,
        assignments: [],
        positionScope: { positions: [], headcount: 0, note: '未提供 employeeCode/employeeId' },
        myWork: { windowDays: WINDOW_DAYS, reports: 0, workDays: 0, minutes: 0, processes: [], hasRecords: false },
        pending: { supported: false, rows: {}, reason: '未指定人员',
          sourceCounts: { dispatch: 0, collaboration: 0, approval: 0 } },
        derivedViews: { myTodo: null },
        note: '缺参：请传 employeeCode（工号）或 employeeId（员工 UUID）',
      };
    }

    // ① 人
    const emp = await pool.query<{
      id: string; code: string | null; name: string | null; status: string | null;
      dept: string | null; dept_code: string | null;
    }>(
      `select e.id::text, e.code, e.name, e.status,
              d.name as dept, d.code as dept_code
         from employee e
         left join department d on d.id = e.department_id
        where e.tenant_id = $1
          and (
            ($2 <> '' and e.code = $2)
            or ($3 <> '' and (e.id::text = $3 or e.name = $3))
          )
        limit 1`,
      [tenantId, code, idOrName],
    );
    const e = emp.rows[0] ?? null;
    if (!e) {
      return {
        employee: null,
        assignments: [],
        positionScope: { positions: [], headcount: 0, note: '员工不存在' },
        myWork: { windowDays: WINDOW_DAYS, reports: 0, workDays: 0, minutes: 0, processes: [], hasRecords: false },
        pending: { supported: false, rows: {}, reason: '员工不存在',
          sourceCounts: { dispatch: 0, collaboration: 0, approval: 0 } },
        derivedViews: { myTodo: null },
        note: `未找到员工（employeeCode=${code || '-'}，employeeId=${idOrName || '-'}）`,
      };
    }

    // ② 本人有效任职（valid_to 为空或未过期）
    const asg = await pool.query<{
      position_id: string; code: string | null; name: string | null;
      group_code: string | null; dept: string | null; kind: string | null; valid_from: string | null;
    }>(
      `select p.id::text as position_id, p.code, p.name, p.group_code,
              coalesce(d.name, '未分部门') as dept, a.assignment_kind as kind,
              a.valid_from::text
         from employment_assignment a
         join position p on p.id = a.position_id
         left join department d on d.id = p.department_id
        where a.tenant_id = $1 and a.employee_id = $2::uuid
          and (a.valid_to is null or a.valid_to >= current_date)
        order by (a.assignment_kind = 'primary') desc, a.valid_from`,
      [tenantId, e.id],
    );

    const roleOf = new Map(ROLE_POSITION_MAP.map((r) => [r.positionId, r.roleId]));
    const assignments = asg.rows.map((r) => ({
      positionId: r.position_id,
      code: r.code ?? '',
      name: r.name ?? '',
      group: r.group_code ?? null,
      department: r.dept === LEGACY_DEPT ? '未分部门' : (r.dept ?? '未分部门'),
      kind: r.kind ?? '',
      roleId: roleOf.get(r.position_id) ?? 'NONE',
      validFrom: r.valid_from ?? null,
    }));

    // 本次视图取哪条任职：query.role 优先，其次 primary（第一条）
    const wantRole = String(q.role ?? '').trim();
    const activeAsg = assignments.find((a) => a.roleId === wantRole) ?? assignments[0] ?? null;
    const roleId = activeAsg?.roleId ?? 'NONE';

    // ③ 该角色族真实岗位 + 只算在职的在岗数（P11 修：原来含离职）
    const mappedIds = ROLE_POSITION_MAP.filter((m) => m.roleId === roleId).map((m) => m.positionId);
    let scopePositions: Array<{ code: string; name: string; department: string; headcount: number }> = [];
    let scopeHeadcount = 0;
    if (mappedIds.length) {
      const scope = await pool.query<{ code: string | null; name: string | null; dept: string | null; n: string }>(
        `select p.code, p.name, coalesce(d.name, '未分部门') as dept,
                (select count(distinct a2.employee_id)
                   from employment_assignment a2
                   join employee e2 on e2.id = a2.employee_id and e2.status = 'active'
                  where a2.position_id = p.id and a2.tenant_id = $1)::text as n
           from position p
           left join department d on d.id = p.department_id
          where p.id = any($2::uuid[])`,
        [tenantId, mappedIds],
      );
      scopePositions = scope.rows
        .map((r) => ({
          code: r.code ?? '',
          name: r.name ?? '',
          department: r.dept === LEGACY_DEPT ? '未分部门' : (r.dept ?? '未分部门'),
          headcount: Number(r.n),
        }))
        .sort((a, b) => b.headcount - a.headcount || a.code.localeCompare(b.code));
      const total = await pool.query<{ n: string }>(
        `select count(distinct a3.employee_id)::text as n
           from employment_assignment a3
           join employee e3 on e3.id = a3.employee_id and e3.status = 'active'
          where a3.tenant_id = $1 and a3.position_id = any($2::uuid[])`,
        [tenantId, mappedIds],
      );
      scopeHeadcount = Number(total.rows[0]?.n ?? 0);
    }

    // ④ 本人近 90 天产出：报工笔数 / 出勤天数（labor_entry × production_report）
    const lab = await pool.query<{ reports: string; days: string; first: string | null; last: string | null }>(
      `select count(distinct l.report_id)::text as reports,
              count(distinct r.business_date)::text as days,
              min(r.business_date)::text as first,
              max(r.business_date)::text as last
         from labor_entry l
         join production_report r on r.id = l.report_id
        where l.tenant_id = $1 and l.employee_id = $2::uuid
          and r.business_date >= current_date - ($3::int || ' days')::interval`,
      [tenantId, e.id, WINDOW_DAYS],
    );
    const reports = Number(lab.rows[0]?.reports ?? 0);
    const workDays = Number(lab.rows[0]?.days ?? 0);

    // ⑤ 工时与工序分布（statWorkerDaily：workerName + processes[].code/minutes）
    const mins = await pool.query<{ total: string; days: string }>(
      `select coalesce(sum((tp->>'minutes')::numeric), 0)::text as total,
              count(distinct d.doc->>'date')::text as days
         from records_data d
         cross join lateral jsonb_array_elements(d.doc->'processes') tp
        where d.tenant_id = $1 and d.kind = 'statWorkerDaily'
          and d.doc->>'workerName' = $2
          and d.doc->>'date' >= to_char(current_date - ($3::int || ' days')::interval, 'YYYY-MM-DD')`,
      [tenantId, e.name, WINDOW_DAYS],
    );
    const totalMinutes = Math.round(Number(mins.rows[0]?.total ?? 0));
    const statDays = Number(mins.rows[0]?.days ?? 0);

    const proc = await pool.query<{ code: string; mins: string; n: string }>(
      `select tp->>'code' as code,
              coalesce(sum((tp->>'minutes')::numeric), 0)::text as mins,
              count(*)::text as n
         from records_data d
         cross join lateral jsonb_array_elements(d.doc->'processes') tp
        where d.tenant_id = $1 and d.kind = 'statWorkerDaily'
          and d.doc->>'workerName' = $2
          and d.doc->>'date' >= to_char(current_date - ($3::int || ' days')::interval, 'YYYY-MM-DD')
        group by 1
        order by 2 desc`,
      [tenantId, e.name, WINDOW_DAYS],
    );
    // 工序码 → 工序名：老库 pubgyxx（gydm → gymc，91 行）是真字典，查不到就只写码不编名
    const dict = await pool.query<{ gydm: string; gymc: string }>(
      `select doc->>'gydm' as gydm, doc->>'gymc' as gymc
         from records_data where tenant_id = $1 and kind = 'legacy.full.pubgyxx'`,
      [tenantId],
    );
    const nameOf = new Map(dict.rows.map((r) => [String(r.gydm ?? ''), String(r.gymc ?? '')]));
    const processes = proc.rows.map((r) => ({
      code: r.code ?? '',
      name: nameOf.get(String(r.code ?? '')) ?? '',
      minutes: Math.round(Number(r.mins)),
      rows: Number(r.n),
      share: totalMinutes > 0 ? Math.round((Number(r.mins) / totalMinutes) * 1000) / 10 : 0,
    }));

    // ⑥ 待办是否有真源
    const pendingRows: Record<string, number> = {};
    for (const t of PENDING_TABLES) {
      const r = await pool.query<{ n: string }>(`select count(*)::text as n from ${t} where tenant_id = $1`, [tenantId]);
      pendingRows[t] = Number(r.rows[0]?.n ?? 0);
    }
    // ⑥b P12：本人真待办（派工单）——这是「派到人」的唯一来源
    const todoR = await pool.query<{
      id: string; dispatch_no: string; dispatch_date: string; order_no: string | null;
      product_code: string | null; process_code: string; process_name: string | null;
      planned_qty: string | null; status: string;
    }>(
      `select i.id::text, o.dispatch_no, o.dispatch_date::text, i.order_no, i.product_code,
              i.process_code, i.process_name, i.planned_qty::text, i.status
         from dispatch_item i
         join dispatch_order o on o.id = i.dispatch_order_id
        where i.tenant_id = $1 and i.assignee_employee_id = $2::uuid
          and i.status in ('pending', 'accepted')
        order by o.dispatch_date desc, i.created_at
        limit 200`,
      [tenantId, e.id],
    );
    const todos = todoR.rows.map((x) => ({
      id: x.id, dispatchNo: x.dispatch_no, dispatchDate: x.dispatch_date,
      orderNo: x.order_no, productCode: x.product_code,
      processCode: x.process_code, processName: x.process_name,
      plannedQty: x.planned_qty === null ? null : Number(x.planned_qty), status: x.status,
    }));
    const pendingSupported = todos.length > 0 || Object.values(pendingRows).some((n) => n > 0);

    // B03：我的待办 = 协同任务本体派生视图（WHERE 承接人=本人 OR 岗位匹配 AND status≠done），
    // 不建待办表；派工/协同/审批三类来源计数随视图返回，供页面空态与来源跳转用。
    const myTodo = await getMyTodoView(pool, tenantId, { employeeId: e.id, limit: 20 });

    // ⑦ 待办底数（P12-0）：本系统没有派工到人，但可以如实给出「可派工订单底数」。
    //   未交订单口径与 page/orderSecondDelivery/list 的 summary 完全一致（khddnr 汇总）。
    //   有排产工序 = 该订单在 khddcpzpgxb 里有工序行（可作为派工依据）。
    const baseRow = await pool.query<{ pend: string; with_sch: string }>(
      `with pend as (
         select btrim(doc->>'wfddbh') as o
           from records_data
          where tenant_id = $1 and kind = 'legacy.full.khddnr'
          group by 1
         having coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) > 0
            and coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0)
              < coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0)
       ), sch as (
         select distinct btrim(doc->>'wfddbh') as o
           from records_data
          where tenant_id = $1 and kind = 'legacy.full.khddcpzpgxb'
       )
       select count(*)::text as pend, count(sch.o)::text as with_sch
         from pend left join sch on sch.o = pend.o`,
      [tenantId],
    );
    const pendingOrders = Number(baseRow.rows[0]?.pend ?? 0);
    const withSchedule = Number(baseRow.rows[0]?.with_sch ?? 0);

    const hasRecords = reports > 0 || statDays > 0;
    // P12：派工只发生在车间一线（计划员/车间管理/班组长/操作工/检验/模具）；
    // 采购、财务、销售等岗位与派工无关，页面不得给它们显示「派工待办」字样。
    const DISPATCH_RELEVANT = new Set(['ROLE-06', 'ROLE-07', 'ROLE-08', 'ROLE-09', 'ROLE-10', 'ROLE-11', 'ROLE-12']);
    const dispatchRelevant = DISPATCH_RELEVANT.has(roleId);
    // 只有车间岗（车间管理/班组长/操作工/检验/模具）才按报工与工时统计；
    // 办公岗（销售/技术/计划/采购/仓库/财务/人事…）不报工，页面上不该出现「无报工记录」这类空话。
    const WORK_TRACKED = new Set(['ROLE-08', 'ROLE-09', 'ROLE-10', 'ROLE-11', 'ROLE-12']);
    const workTracked = WORK_TRACKED.has(roleId);
    return {
      employee: {
        id: e.id,
        code: e.code ?? '',
        name: e.name ?? '',
        status: e.status ?? '',
        department: e.dept === LEGACY_DEPT ? '未分部门' : (e.dept ?? '未分部门'),
        departmentIsLegacy: e.dept === LEGACY_DEPT,
      },
      assignments,
      role: { roleId, positionName: activeAsg?.name ?? '', positionCode: activeAsg?.code ?? '', workTracked },
      positionScope: {
        positions: scopePositions,
        headcount: scopeHeadcount,
        note: roleId === 'NONE'
          ? '该岗位在 25 角色族里无对应视图（NONE）：页面应如实说明，不得借用其他角色视图'
          : '在岗数只计 employee.status=active（离职不计）',
      },
      myWork: {
        windowDays: WINDOW_DAYS,
        reports,
        workDays,
        statDays,
        minutes: totalMinutes,
        processes,
        hasRecords,
        firstDay: lab.rows[0]?.first ?? null,
        lastDay: lab.rows[0]?.last ?? null,
      },
      pending: {
        relevant: dispatchRelevant,
        supported: pendingSupported,
        rows: pendingRows,
        // 2026-12-13 用户令：非派工岗（采购/财务/仓库/经营…）不再给「本人当前无派工单」这类空话，
        // 也不写「本岗位不涉及车间派工」的自证句——本岗与派工无关就整句不出现（reason 置空）。
        reason: dispatchRelevant
          ? (todos.length
            ? `本人有 ${todos.length} 条派工待办（来自派工单，真数据）`
            : '本人当前无派工单')
          : '',
        todos,
        sourceCounts: {
          dispatch: todos.length,
          collaboration: myTodo.total,
          approval: myTodo.sourceCounts.approval,
        },
        collaboration: {
          view: myTodo.view,
          total: myTodo.total,
          truncated: myTodo.truncated,
          byStatus: myTodo.byStatus,
          positions: myTodo.positions,
          items: myTodo.items,
          sources: myTodo.sources,
        },
        /** P12-0 待办底数：未交订单有多少、其中多少有排产工序可作为派工依据 */
        base: {
          pendingOrders,
          withSchedule,
          withoutSchedule: Math.max(pendingOrders - withSchedule, 0),
          note: '本系统尚未记录派工到人；以上是「可派工订单底数」，不是某人的待办。'
            + '无排产记录的订单需线下派工单补录后才能派工。',
        },
      },
      derivedViews: { myTodo },
      note: '全部按现有数据聚合：employee/employment_assignment/position、labor_entry×production_report、statWorkerDaily。'
        + '不从他人数据推断本人任务；无真源写「未取得」。'
        + '待办为协同任务本体（collaborationTask）的派生视图（B03），不建独立待办表。',
    };
  });

  return routes;
}
