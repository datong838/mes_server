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

/**
 * 角色族指标卡的真值（2026-12-13 用户令：任何业务数字不许写死，指标卡也不能全「—」）。
 *
 * 只给**口径明确、能逐项说清来源**的角色；未列出的角色返回空数组，前端保持原样，
 * 绝不为了填满卡片而编数。
 *
 * ROLE-25「企业管理」= 最高权限管理岗（总经理/董事长级）：看的是全厂跨部门卡点，
 * 与 `ai/role-facts.ts` 的 ROLE-25 分支同源同口径（一处改，两处一致）。
 */
async function roleMetrics(
  pool: Pool,
  tenantId: string,
  roleId: string,
): Promise<Array<{ label: string; value: number; note: string; href?: string }>> {
  // ── 计划（ROLE-06）：未交订单与排产覆盖 ─────────────────────────
  // 与 ai/role-facts.ts ROLE-06 分支同口径；数字全部现算，不缓存。
  if (roleId === 'ROLE-06') {
    const del = await pool.query<{ pend: string; with_sch: string }>(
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
           from records_data where tenant_id = $1 and kind = 'legacy.full.khddcpzpgxb'
       )
       select count(*)::text as pend, count(sch.o)::text as with_sch
         from pend left join sch on sch.o = pend.o`,
      [tenantId],
    );
    const pend = Number(del.rows[0]?.pend ?? 0);
    const withSch = Number(del.rows[0]?.with_sch ?? 0);
    return [
      { label: '未交订单', value: pend, note: 'khddnr 按工单汇总：已发 > 0 且 已发 < 订货 的订单数', href: '/planning/calendar' },
      { label: '无排产记录', value: Math.max(pend - withSch, 0), note: '上述未交订单中，khddcpzpgxb 查不到排产工序的张数（需先补排产）', href: '/planning/calendar' },
      { label: '已有排产工序', value: withSch, note: '上述未交订单中，已有排产工序可往下派工的张数', href: '/production/demand-allocation' },
    ];
  }

  // ── 系统运维管理（ROLE-26）：全站视角的系统规模真数 ───────────────
  // 2026-12-18 用户令：给系统占位账号（MES系统支持岗位）一个能看全站功能/页面/业务的管理视角。
  // 指标全部来自组织真表 count(*)；只描述系统规模，不编业务单据。
  if (roleId === 'ROLE-26') {
    const r = await pool.query<{ staff: string; posts: string; depts: string }>(
      `select (select count(*) from employee where tenant_id = $1 and status = 'active')::text as staff,
              (select count(*) from position where tenant_id = $1)::text as posts,
              (select count(*) from department where tenant_id = $1)::text as depts`,
      [tenantId],
    );
    return [
      { label: '在岗人员', value: Number(r.rows[0]?.staff ?? 0), note: '员工主档 · 在职人数' },
      { label: '岗位目录', value: Number(r.rows[0]?.posts ?? 0), note: '组织岗位目录 · 岗位数' },
      { label: '组织部门', value: Number(r.rows[0]?.depts ?? 0), note: '组织架构 · 部门数' },
    ];
  }

  // ── 采购（ROLE-13 采购员 / ROLE-14 采购主管）：到货未收满 ─────────
  if (roleId === 'ROLE-13' || roleId === 'ROLE-14') {
    const r = await pool.query<{ rows: string; short: string; cgdh: string; short_cgdh: string; sup: string; short_sup: string }>(
      `select count(*)::text as rows,
              count(*) filter (where coalesce(nullif(doc->>'shsl','')::numeric, 0)
                                 < coalesce(nullif(doc->>'cgsl','')::numeric, 0))::text as short,
              count(distinct doc->>'cgdh')::text as cgdh,
              count(distinct doc->>'cgdh') filter (where coalesce(nullif(doc->>'shsl','')::numeric, 0)
                                 < coalesce(nullif(doc->>'cgsl','')::numeric, 0))::text as short_cgdh,
              count(distinct doc->>'khdm')::text as sup,
              count(distinct doc->>'khdm') filter (where coalesce(nullif(doc->>'shsl','')::numeric, 0)
                                 < coalesce(nullif(doc->>'cgsl','')::numeric, 0))::text as short_sup
         from records_data where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'`,
      [tenantId],
    );
    const v = r.rows[0];
    return [
      { label: '未收满行', value: Number(v?.short ?? 0), note: `到货明细 ${Number(v?.rows ?? 0).toLocaleString('zh-CN')} 行中实收 < 采购量的行数`, href: '/purchase/order-review' },
      { label: '未收满采购单', value: Number(v?.short_cgdh ?? 0), note: `全部采购单 ${Number(v?.cgdh ?? 0).toLocaleString('zh-CN')} 张中，仍欠量的单数`, href: '/purchase/order-review' },
      { label: '未收满供应商', value: Number(v?.short_sup ?? 0), note: `全部供应商 ${Number(v?.sup ?? 0).toLocaleString('zh-CN')} 家中，仍有欠量的家数`, href: '/purchase/journeys' },
    ];
  }

  if (roleId !== 'ROLE-25') return [];

  // ① 交付端：未交订单总数 与 其中无排产记录数（口径同 ROLE-06 / role-facts）
  const del = await pool.query<{ pend: string; with_sch: string }>(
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
         from records_data where tenant_id = $1 and kind = 'legacy.full.khddcpzpgxb'
     )
     select count(*)::text as pend, count(sch.o)::text as with_sch
       from pend left join sch on sch.o = pend.o`,
    [tenantId],
  );
  const pend = Number(del.rows[0]?.pend ?? 0);
  const withSch = Number(del.rows[0]?.with_sch ?? 0);

  // ② 采购端：到货明细中未收满行数
  const buy = await pool.query<{ rows: string; short: string }>(
    `select count(*)::text as rows,
            count(*) filter (
              where coalesce(nullif(doc->>'shsl','')::numeric, 0)
                  < coalesce(nullif(doc->>'cgsl','')::numeric, 0))::text as short
       from records_data where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'`,
    [tenantId],
  );

  // ③ 生产端：全厂近 90 天报工笔数（管理岗看全厂，不看本人）
  const lab = await pool.query<{ reports: string }>(
    `select count(*)::text as reports
       from labor_entry l join production_report r on r.id = l.report_id
      where l.tenant_id = $1 and r.business_date >= current_date - interval '90 days'`,
    [tenantId],
  );

  return [
    {
      label: '未交订单无排产',
      value: Math.max(pend - withSch, 0),
      note: `未交订单 ${pend.toLocaleString('zh-CN')} 张中，无排产工序（现场无工序可执行）的张数`,
      href: '/planning/calendar',
    },
    {
      label: '采购未收满行',
      value: Number(buy.rows[0]?.short ?? 0),
      note: `到货明细 ${Number(buy.rows[0]?.rows ?? 0).toLocaleString('zh-CN')} 行中，实收 < 采购量的行数`,
      href: '/purchase/order-review',
    },
    {
      label: '全厂近90天报工',
      value: Number(lab.rows[0]?.reports ?? 0),
      note: 'labor_entry × production_report，近 90 天全厂报工笔数',
      href: '/production/output-summary',
    },
  ];
}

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
              count(distinct e.id)::text                          as headcount
         from position p
         left join department d on d.id = p.department_id
         left join employment_assignment a
                on a.position_id = p.id and a.tenant_id = $1
         left join employee e on e.id = a.employee_id and e.status = 'active'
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
         join employee e on e.id = a.employee_id and e.status = 'active'
        where a.tenant_id = $1 and a.position_id = any($2::uuid[])`,
      [tenantId, ids],
    );

    const deptRows = await pool.query<{ name: string; n: string }>(
      `select coalesce(d.name, '未分部门') as name,
              count(distinct a.employee_id)::text as n
         from employment_assignment a
         join employee e on e.id = a.employee_id and e.status = 'active'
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
      metrics: await roleMetrics(pool, tenantId, roleId),
      note: pendingSupported
        ? '派工表已有数据，可按岗位接待办'
        : '库内无岗位待办：5 张派工表全 0 行，production_order 无责任岗字段（页面应显示空态，不放假任务）',
    };
  });

  return routes;
}
