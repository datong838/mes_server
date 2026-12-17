/**
 * ai/role-facts.ts —— 按岗位装配「可逐行核对」的业务事实（P14，2026-12-13 用户令）
 *
 * 用户原话：「AI 辅助核对 · 岗位办理要点的真正用途，是真实帮该岗位该人员解决问题干活，
 * 特别是费劲的数据细节核对、业务细节核对，不能仅仅做个样子。」
 *
 * 之前的问题：上下文只有岗位目录（在岗几人），AI 只能回「未取得」——样子工程。
 * 本文件按角色族查真库，给到**单据级明细**，让 AI 能做逐行核对：
 *   · 采购（13/14）：未收满采购行（实收 < 采购量）逐行欠量、期限
 *   · 计划（06）：未交订单里哪些没有排产工序
 *   · 车间（07/08/09/10/11/12）：本人派工待办 vs 本人近 90 天报工/工时
 *   · 其它角色：给该域的关键计数，并明确「逐行数据源未接入」，不装样子
 *
 * 全部只读、限量（每类 ≤8 行），查不到写「未取得」，不编造。
 */
import type { Pool } from 'pg';

export interface RoleFacts {
  /** 事实块标题（用于 system 消息分段） */
  title: string;
  /** 逐行事实（可直接被 AI 引用核对） */
  lines: string[];
  /** 该领域是否有逐行数据源；false 时页面/AI 应说明「未接入」 */
  hasDetail: boolean;
}

const empty = (title: string, note: string): RoleFacts => ({ title, lines: [note], hasDetail: false });

export async function assembleRoleFacts(
  pool: Pool,
  tenantId: string,
  roleId: string,
  employeeId?: string,
): Promise<RoleFacts> {
  // ── 采购（采购员/采购主管·委外协调）────────────────────────────
  if (roleId === 'ROLE-13' || roleId === 'ROLE-14') {
    const cnt = await pool.query<{ rows: string; short: string }>(
      `select count(*)::text as rows,
              count(*) filter (
                where coalesce(nullif(doc->>'shsl','')::numeric, 0)
                    < coalesce(nullif(doc->>'cgsl','')::numeric, 0))::text as short
         from records_data where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'`,
      [tenantId],
    );
    const top = await pool.query<{
      cgdh: string | null; wlgg: string | null; cldm: string | null; khdm: string | null;
      cgsl: string | null; shsl: string | null; jldw: string | null; cgqx: string | null;
    }>(
      `select doc->>'cgdh' as cgdh, doc->>'wlgg' as wlgg, doc->>'cldm' as cldm,
              doc->>'khdm' as khdm, doc->>'cgsl' as cgsl, doc->>'shsl' as shsl,
              doc->>'jldw' as jldw, doc->>'cgqx' as cgqx
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'
          and coalesce(nullif(doc->>'shsl','')::numeric, 0)
              < coalesce(nullif(doc->>'cgsl','')::numeric, 0)
        order by (coalesce(nullif(doc->>'cgsl','')::numeric,0)
                - coalesce(nullif(doc->>'shsl','')::numeric,0)) desc
        limit 8`,
      [tenantId],
    );
    const c = cnt.rows[0];
    const lines = [
      `采购到货明细共 ${Number(c?.rows ?? 0).toLocaleString('zh-CN')} 行，其中未收满（实收 < 采购量）`
        + `${Number(c?.short ?? 0).toLocaleString('zh-CN')} 行。`,
      '未收满前 8 行（按欠量降序；欠 = 采购量 − 实收）：',
      ...top.rows.map((r) => {
        const cg = Number(r.cgsl ?? 0);
        const sh = Number(r.shsl ?? 0);
        const short = Math.round((cg - sh) * 1000) / 1000;
        return `- 采购单 ${r.cgdh ?? '未取得'} · ${r.wlgg || r.cldm || '物料未取得'} · 供应商 ${r.khdm ?? '未取得'}`
          + ` · 采购 ${cg}${r.jldw ?? ''} / 实收 ${sh} / 欠 ${short} · 采购期限 ${(r.cgqx ?? '').slice(0, 10) || '未取得'}`;
      }),
    ];
    return { title: '采购到货明细（未收满行）', lines, hasDetail: top.rows.length > 0 };
  }

  // ── 计划（计划员）──────────────────────────────────────────────
  if (roleId === 'ROLE-06') {
    const base = await pool.query<{ pend: string; with_sch: string }>(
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
    const pend = Number(base.rows[0]?.pend ?? 0);
    const withSch = Number(base.rows[0]?.with_sch ?? 0);
    const top = await pool.query<{
      o: string; cp: string | null; khddbh: string | null; ord: string; shp: string; pending: string; due: string | null;
    }>(
      `with pend as (
         select btrim(doc->>'wfddbh') as o,
                max(doc->>'cpdm') as cp,
                max(coalesce(doc->>'khddbh','')) as khddbh,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0) as ord,
                coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) as shp,
                max(coalesce(doc->>'jhsj','')) as due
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
       select p.o, p.cp, p.khddbh, p.ord::text, p.shp::text, (p.ord - p.shp)::text as pending,
              case when p.due is null or p.due = '' or p.due < '2000-01-01' then null else p.due end as due
         from pend p left join sch on sch.o = p.o
        where sch.o is null
        order by (p.ord - p.shp) desc
        limit 8`,
      [tenantId],
    );
    return {
      title: '未交订单与排产覆盖',
      lines: [
        `未交订单 ${pend.toLocaleString('zh-CN')} 张：有排产工序 ${withSch.toLocaleString('zh-CN')} 张、`
          + `**无排产记录 ${(pend - withSch).toLocaleString('zh-CN')} 张**。`,
        '未交且无排产前 8 张（按欠量降序；欠 = 订货量 − 已发量）：',
        ...top.rows.map((r) => `- 订单 ${r.o} · 产品 ${r.cp ?? '未取得'} · 客户单号 ${r.khddbh || '未取得'}`
          + ` · 订 ${Number(r.ord).toLocaleString('zh-CN')} / 已发 ${Number(r.shp).toLocaleString('zh-CN')}`
          + ` / 欠 ${Number(r.pending).toLocaleString('zh-CN')} · 交期 ${(r.due ?? '').slice(0, 10) || '未取得'}`),
      ],
      hasDetail: top.rows.length > 0,
    };
  }

  // ── 车间（车间管理/班组/操作/检验/模具）─────────────────────────
  if (['ROLE-07', 'ROLE-08', 'ROLE-09', 'ROLE-10', 'ROLE-11', 'ROLE-12'].includes(roleId)) {
    const lines: string[] = [];
    if (!employeeId) {
      lines.push('未提供员工身份，只能给岗位族口径；人员级核对需按工号查询。');
    } else {
      const todo = await pool.query<{
        no: string; date: string; order_no: string | null; process_name: string | null; qty: string | null; status: string;
      }>(
        `select o.dispatch_no as no, o.dispatch_date::text as date, i.order_no, i.process_name,
                i.planned_qty::text as qty, i.status
           from dispatch_item i join dispatch_order o on o.id = i.dispatch_order_id
          where i.tenant_id = $1 and i.assignee_employee_id = $2::uuid
            and i.status in ('pending', 'accepted')
          order by o.dispatch_date desc limit 5`,
        [tenantId, employeeId],
      );
      lines.push(todo.rows.length
        ? `本人当前派工待办 ${todo.rows.length} 条（最多列 5）：`
        : '本人当前派工待办：0 条（未派工即无待办）。');
      for (const t of todo.rows) {
        lines.push(`- ${t.no} · ${t.date} · 订单 ${t.order_no ?? '未取得'} · 工序 ${t.process_name ?? '未取得'}`
          + ` · 计划 ${t.qty ?? '—'} · 状态 ${t.status === 'pending' ? '待开工' : '已开工'}`);
      }
      // 分开查：报工笔数/出勤（按 employee_id）与工时（statWorkerDaily 按姓名），避免相关子查询跨分组
      const work = await pool.query<{ reports: string; days: string }>(
        `select count(distinct l.report_id)::text as reports,
                count(distinct r.business_date)::text as days
           from labor_entry l
           join production_report r on r.id = l.report_id
          where l.tenant_id = $1 and l.employee_id = $2::uuid
            and r.business_date >= current_date - interval '90 days'`,
        [tenantId, employeeId],
      );
      const nm = await pool.query<{ name: string }>(
        'select name from employee where tenant_id = $1 and id = $2::uuid limit 1',
        [tenantId, employeeId],
      );
      const minsR = await pool.query<{ minutes: string }>(
        `select coalesce(sum((tp->>'minutes')::numeric), 0)::text as minutes
           from records_data d
           cross join lateral jsonb_array_elements(d.doc->'processes') tp
          where d.tenant_id = $1 and d.kind = 'statWorkerDaily'
            and d.doc->>'workerName' = $2
            and d.doc->>'date' >= to_char(current_date - interval '90 days','YYYY-MM-DD')`,
        [tenantId, nm.rows[0]?.name ?? ''],
      );
      const w = work.rows[0];
      const mins = Number(minsR.rows[0]?.minutes ?? 0);
      lines.push(`本人近 90 天：报工 ${Number(w?.reports ?? 0)} 笔 · 出勤 ${Number(w?.days ?? 0)} 天`
        + ` · 工时 ${Math.round(mins / 60 * 10) / 10} 小时。`);
      lines.push('核对要点：逐条比对「派工计划量」与「本人报工笔数/工时」是否对得上，指出漏报、重复报或未开工的项。');
    }
    return { title: '本人派工与报工', lines, hasDetail: !!employeeId };
  }

  // ── 企业管理（ROLE-25 · 最高权限管理岗）2026-12-13 用户令 ─────────
  // 「企业管理」= 总经理/董事长级，看的不是某一单，而是**跨部门卡点与口径矛盾**：
  // 交付欠量 ↔ 排产覆盖、采购欠量 ↔ 到货、报工 ↔ 工时。全部来自真库聚合，逐行限量 5。
  if (roleId === 'ROLE-25') {
    const lines: string[] = [];

    // ① 交付端：未交订单与排产覆盖（口径同 ROLE-06，改列前 5）
    const del = await pool.query<{
      o: string; cp: string | null; khddbh: string | null; ord: string; shp: string; due: string | null;
    }>(
      `with pend as (
         select btrim(doc->>'wfddbh') as o,
                max(doc->>'cpdm') as cp,
                max(coalesce(doc->>'khddbh','')) as khddbh,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric), 0) as ord,
                coalesce(sum(nullif(doc->>'sjfhsl','')::numeric), 0) as shp,
                max(coalesce(doc->>'jhsj','')) as due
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
       select p.o, p.cp, p.khddbh, p.ord::text, p.shp::text,
              case when p.due is null or p.due = '' or p.due < '2000-01-01' then null else p.due end as due
         from pend p left join sch on sch.o = p.o
        where sch.o is null
        order by (p.ord - p.shp) desc
        limit 5`,
      [tenantId],
    );
    const delCnt = await pool.query<{ pend: string; with_sch: string }>(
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
    const dPend = Number(delCnt.rows[0]?.pend ?? 0);
    const dWith = Number(delCnt.rows[0]?.with_sch ?? 0);
    lines.push(`【交付端】未交订单 ${dPend.toLocaleString('zh-CN')} 张：有排产工序 ${dWith.toLocaleString('zh-CN')} 张、`
      + `无排产记录 ${(dPend - dWith).toLocaleString('zh-CN')} 张（后者现场没有工序可执行）。`);
    if (del.rows.length) {
      lines.push('未交且无排产 · 欠量最大前 5 张（欠 = 订货量 − 已发量）：');
      for (const r of del.rows) {
        lines.push(`- 订单 ${r.o} · 产品 ${r.cp ?? '未取得'} · 客户单号 ${r.khddbh || '未取得'}`
          + ` · 订 ${Number(r.ord).toLocaleString('zh-CN')} / 已发 ${Number(r.shp).toLocaleString('zh-CN')}`
          + ` / 欠 ${(Number(r.ord) - Number(r.shp)).toLocaleString('zh-CN')} · 交期 ${(r.due ?? '').slice(0, 10) || '未取得'}`);
      }
    }

    // ② 采购端：到货未收满（口径同 13/14，改列前 5）
    const buyCnt = await pool.query<{ rows: string; short: string }>(
      `select count(*)::text as rows,
              count(*) filter (
                where coalesce(nullif(doc->>'shsl','')::numeric, 0)
                    < coalesce(nullif(doc->>'cgsl','')::numeric, 0))::text as short
         from records_data where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'`,
      [tenantId],
    );
    const buy = await pool.query<{
      cgdh: string | null; wlgg: string | null; cldm: string | null; khdm: string | null;
      cgsl: string | null; shsl: string | null; jldw: string | null; cgqx: string | null;
    }>(
      `select doc->>'cgdh' as cgdh, doc->>'wlgg' as wlgg, doc->>'cldm' as cldm, doc->>'khdm' as khdm,
              doc->>'cgsl' as cgsl, doc->>'shsl' as shsl, doc->>'jldw' as jldw, doc->>'cgqx' as cgqx
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'
          and coalesce(nullif(doc->>'shsl','')::numeric, 0) < coalesce(nullif(doc->>'cgsl','')::numeric, 0)
        order by (coalesce(nullif(doc->>'cgsl','')::numeric, 0)
                - coalesce(nullif(doc->>'shsl','')::numeric, 0)) desc
        limit 5`,
      [tenantId],
    );
    lines.push(`【采购端】到货明细 ${Number(buyCnt.rows[0]?.rows ?? 0).toLocaleString('zh-CN')} 行，`
      + `未收满 ${Number(buyCnt.rows[0]?.short ?? 0).toLocaleString('zh-CN')} 行。`);
    if (buy.rows.length) {
      lines.push('未收满 · 欠量最大前 5 行（欠 = 采购量 − 实收）：');
      for (const r of buy.rows) {
        const cg = Number(r.cgsl ?? 0);
        const sh = Number(r.shsl ?? 0);
        lines.push(`- 采购单 ${r.cgdh ?? '未取得'} · ${r.wlgg || r.cldm || '物料未取得'} · 供应商 ${r.khdm ?? '未取得'}`
          + ` · 采购 ${cg}${r.jldw ?? ''} / 实收 ${sh} / 欠 ${Math.round((cg - sh) * 1000) / 1000}`
          + ` · 采购期限 ${(r.cgqx ?? '').slice(0, 10) || '未取得'}`);
      }
    }

    // ③ 生产端：全厂近 90 天报工与工时（管理岗看全厂，不看本人）
    const lab = await pool.query<{ reports: string; days: string }>(
      `select count(*)::text as reports, count(distinct r.business_date)::text as days
         from labor_entry l join production_report r on r.id = l.report_id
        where l.tenant_id = $1 and r.business_date >= current_date - interval '90 days'`,
      [tenantId],
    );
    const mins = await pool.query<{ minutes: string }>(
      `select coalesce(sum((tp->>'minutes')::numeric), 0)::text as minutes
         from records_data d
         cross join lateral jsonb_array_elements(d.doc->'processes') tp
        where d.tenant_id = $1 and d.kind = 'statWorkerDaily'
          and d.doc->>'date' >= to_char(current_date - interval '90 days','YYYY-MM-DD')`,
      [tenantId],
    );
    const hours = Math.round(Number(mins.rows[0]?.minutes ?? 0) / 60);
    lines.push(`【生产端】全厂近 90 天：报工 ${Number(lab.rows[0]?.reports ?? 0).toLocaleString('zh-CN')} 笔`
      + ` · 出勤 ${Number(lab.rows[0]?.days ?? 0).toLocaleString('zh-CN')} 个工作日`
      + ` · 工时 ${hours.toLocaleString('zh-CN')} 小时（statWorkerDaily 汇总）。`);

    lines.push('核对要点（管理岗跨部门对口径）：①欠量订单有没有对应排产与报工，缺口在计划还是现场；'
      + '②采购欠料是否卡住上述订单的齐套；③报工工时与订单产出是否同向。'
      + '引用必须落到上面的具体单号与数值，逐条给「一致 / 差多少」。');
    lines.push('本块是跨部门汇总，只覆盖交付、采购、报工三域；要核质量、资金、库存的逐行单据，'
      + '请先说明单据类型，本系统按类型取现有数据。');
    return { title: '经营管理 · 跨部门卡点', lines, hasDetail: del.rows.length > 0 || buy.rows.length > 0 };
  }

  // ── 其它角色：只给域计数，并明确没有逐行源 ──────────────────────
  const domain: Record<string, [string, string]> = {
    'ROLE-01': ['销售', '未交订单（khddnr 汇总）'],
    'ROLE-02': ['销售', '未交订单（khddnr 汇总）'],
    'ROLE-03': ['销售', '未交订单（khddnr 汇总）'],
    'ROLE-15': ['仓储', '入库单 clrkdml / 出库单 clckdml'],
    'ROLE-16': ['仓储', '入库单 clrkdml / 出库单 clckdml'],
    'ROLE-17': ['财务', '资金流水 hkhl / 应付款 temp_yfkqc'],
    'ROLE-18': ['财务', '资金流水 hkhl'],
    'ROLE-19': ['财务', '资金流水 hkhl'],
  };
  const hit = domain[roleId];
  if (hit) {
    return empty(hit[0], `本岗（${roleId}）暂无逐行核对数据源接入；当前仅能提供 ${hit[1]} 的汇总计数，`
      + '逐行核对待数据源接入后再开放。不得据此编造单据内容。');
  }
  return empty('岗位数据', `本岗（${roleId}）暂无接入的核对数据源；如确需核对，请说明要核哪张单据/哪个口径。`);
}

export function factsToMessage(f: RoleFacts): string {
  return [
    '',
    `【本岗位业务事实 · ${f.title}】`,
    ...f.lines.map((l) => l),
    f.hasDetail
      ? '以上为现有数据逐行取数（已限量）。核对时必须引用具体单据号与数值，逐条给结论（一致 / 差多少），不得泛泛而谈。\n'
        + '**算术可核要求**：凡汇总、差值、占比等派生数字，必须在同一句给出计算依据'
        + '（例：其余 687 行（=688−1）；未收满占比 7.47%（=688÷9,209）；两行合计欠 60,000kg（=30,000+30,000））。'
        + '未给依据的派生数字会被判「未溯源」，无法采纳。'
      : '本岗暂无逐行数据源：如实说明「未接入」，不要凭空给单据或数值。',
  ].join('\n');
}
