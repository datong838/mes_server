/**
 * 未来 7 天排班计划生成器（确定性、可重跑、每日自动执行）
 *
 * 口径（2026-12-15 用户确认）：
 *  - 在册操作类员工全员可上，每人每天 8h、一个班次（白班 08:00–16:00 / 中班 16:00–24:00）。
 *  - 近一周（截至基准日的最近 7 个有报工日）天天上班的人（7/7）必须安排，除非有未来请假记录。
 *    本库没有请假表（attendance_entry 0 行、无 leave 类表/kind），因此请假记录视为空，全勤者必须排到。
 *  - 班组：按近 90 天 labor_entry → production_report.team_id 真实报工班组（出现次数最多），
 *    不再用部门挂班组（挤压/精切共用部门会重复）。
 *  - 班次：按近 90 天报工时段的多数（08–16=白班，≥16=中班），无记录默认白班。
 *  - 技能与产出节拍：statWorkerDaily.processes（近 90 天，按工序 code 的分钟数）；
 *    节拍 pcs/h 取 produceFinishDetails（近 90 天单人报工：quantity / workHour），无个人值用同工序中位，再无则跳过不编。
 *  - 订单池（2026-12-15 二次定版，正向口径，见 tasknet/补充检查-链路顺序与排程台-20261215/调研-排期池正向口径与老库完工回写链路-20261215.md）：
 *    排期必须从客户订单确认（khddml.zt=05）正向来，不看报工侧（production_order 主体来自报工 flowVouId，是执行记录）。
 *    三段口径：A 在制未完（排产项目 ypcsl−ywgsl>0，键 (cpdm,hssl)=(wlxh,ypcsl) 精确匹配，优先）
 *              B 已产未发（匹配到已完成项目，默认不排） C 未进车间（无项目匹配，按订货−实发余量 × hssl/dhsl 换算支数）。
 *    窗口：交期 ∈ [基准日−60天, 未来]（>60 天老存量不排）；排除 1900 脏交期与作废单（zt=02）。
 *    工序来源：A 段用项目自身排产明细（khddPmDetails 按项目工序）；B/C 段按产品标准路线 produceRoadMap 展开为任务序列。
 *    数量口径：任务量 = 支数（A: ypcsl−ywgsl；C: 余量×hssl/dhsl），与节拍（支/h）同单位。
 *    （2026-12-15 修正一：原未过滤历史，2024-08/09 已报工完的老单排满 7 天；修正二：报工侧订单池整体废弃。）
 *  - 落库：records_data kind='schedulePlanDay' key=<date>（整日幂等替换）、kind='schedulePlanRun'。
 *
 * 用法：
 *   ./node_modules/.bin/tsx scripts/run-daily-schedule.ts [--from=2026-11-27] [--days=7] [--dry-run] [--out=/tmp/plan.json]
 */

import { Pool } from 'pg';
import { writeFileSync } from 'node:fs';

const DSN = process.env.MES_DATABASE_URL || process.env.DATABASE_URL || 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01';
const TENANT = process.env.TENANT_ID || '11111111-1111-4111-8111-111111111111';
const RULE_VERSION = 'daily-plan-v1';

const argv = process.argv.slice(2);
const argOf = (name: string): string | undefined => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const hasFlag = (name: string) => argv.includes(`--${name}`);
const DAYS = Math.min(14, Math.max(1, Number(argOf('days')) || 7));
const DRY = hasFlag('dry-run');
const OUT = argOf('out');
const PICK = argOf('pick'); // schedule-pool.page.ts 浮层勾选重排：读 records_data kind=schedulePoolPick key=<PICK> 的勾选集合
const SHIFT_HOURS = 8;

const pad2 = (n: number) => String(n).padStart(2, '0');
const isoOf = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const hhmm = (hour: number) => {
  const h = Math.floor(hour);
  const m = Math.round((hour - h) * 60);
  return `${pad2(h)}:${pad2(m >= 60 ? 59 : m)}`;
};
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const SHIFT_START: Record<string, number> = { 白班: 8, 中班: 16 };
const DEPT_FALLBACK_TEAM: Record<string, string> = {
  '制造二科(加工)': '加工甲班',
  '制造三科(喷涂)': '喷涂甲班',
  '制造四科(全检)': '检验包装',
  '制造一科(挤压)': '挤压A班',
};

async function main() {
  const pool = new Pool({ connectionString: DSN, max: 4 });
  const client = await pool.connect();
  try {
    // 0) 基准日 = 最近有 labor_entry 的日期（可用 --from 指定生成起始日）
    let baseDate = '';
    if (argOf('from')) {
      baseDate = addDays(argOf('from')!, -1);
    } else {
      const b = await client.query<{ d: string | null }>(
        `select max(starts_at::date)::text d from labor_entry where tenant_id = $1::uuid`,
        [TENANT],
      );
      baseDate = b.rows[0]?.d || '';
    }
    if (!baseDate) throw new Error('没有 labor_entry 基准日');
    const startDate = argOf('from') || addDays(baseDate, 1);
    const dates = Array.from({ length: DAYS }, (_, i) => addDays(startDate, i));

    // 最近 7 个有报工日（截至 baseDate）
    const d7r = await client.query<{ d: string }>(
      `select distinct starts_at::date::text d from labor_entry
        where tenant_id = $1::uuid and starts_at::date <= $2::date
        order by 1 desc limit 7`,
      [TENANT, baseDate],
    );
    const last7Dates = d7r.rows.map((x) => x.d);
    const since90 = addDays(baseDate, -90);

    // 1) 工序字典
    const opsR = await client.query<{ code: string; name: string }>(
      `select code, name from operation_type where tenant_id = $1::uuid`,
      [TENANT],
    );
    const opName = new Map(opsR.rows.map((x) => [String(x.code), x.name]));

    // 2) 花名册：四车间部门在册员工，排除管理/非操作岗位
    const rosterR = await client.query<{
      emp_id: string; code: string; name: string; dept: string; pos: string;
    }>(
      `with depts as (
         select id, name from department
          where name in ('制造二科(加工)','制造三科(喷涂)','制造四科(全检)','制造一科(挤压)')
       )
       select e.id::text emp_id, e.code, e.name, d.name dept,
              coalesce(lp.pos, '(无岗位)') pos
         from employee e
         join depts d on d.id = e.department_id
         left join lateral (
           select p.name pos from employment_assignment ea
             join position p on p.id = ea.position_id
            where ea.employee_id = e.id
            order by ea.effective_from_at desc nulls last
            limit 1
         ) lp on true
        where e.tenant_id = $1::uuid and e.status = 'active'
          and coalesce(lp.pos, '') !~ '(班长|组长|技术员|主任|经理|检验)$'
        order by e.code`,
      [TENANT],
    );

    // 3) 班组推断（近 90 天 labor_entry → production_report.team_id 最多）
    const teamR = await client.query<{ emp_id: string; team_id: string; team_name: string; team_code: string; n: string }>(
      `select le.employee_id::text emp_id, t.id::text team_id, t.name team_name, t.code team_code, count(*)::text n
         from labor_entry le
         join production_report pr on pr.id = le.report_id and pr.tenant_id = le.tenant_id
         join team t on t.id = pr.team_id
        where le.tenant_id = $1::uuid and le.starts_at::date >= $2::date
        group by 1,2,3,4`,
      [TENANT, since90],
    );
    const teamBest = new Map<string, { id: string; name: string; code: string; n: number }>();
    for (const r of teamR.rows) {
      const cur = teamBest.get(r.emp_id);
      const n = Number(r.n);
      if (!cur || n > cur.n) teamBest.set(r.emp_id, { id: r.team_id, name: r.team_name, code: r.team_code, n });
    }
    const allTeamsR = await client.query<{ id: string; name: string; code: string }>(
      `select id::text id, name, code from team where tenant_id = $1::uuid order by name`,
      [TENANT],
    );
    const teamByName = new Map(allTeamsR.rows.map((x) => [x.name, x]));

    // 4) 班次推断 + 近 7 日出勤 + 近 90 天时段
    const shiftR = await client.query<{ emp_id: string; day_n: string; night_n: string }>(
      `select employee_id::text emp_id,
              sum(case when extract(hour from starts_at) >= 8 and extract(hour from starts_at) < 16 then 1 else 0 end)::text day_n,
              sum(case when extract(hour from starts_at) >= 16 then 1 else 0 end)::text night_n
         from labor_entry
        where tenant_id = $1::uuid and starts_at::date >= $2::date
        group by 1`,
      [TENANT, since90],
    );
    const shiftByEmp = new Map(shiftR.rows.map((x) => [x.emp_id, Number(x.night_n) > Number(x.day_n) ? '中班' : '白班']));

    const att7R = await client.query<{ emp_id: string; days: string }>(
      `select employee_id::text emp_id, count(distinct starts_at::date)::text days
         from labor_entry
        where tenant_id = $1::uuid and starts_at::date = any($2::date[])
        group by 1`,
      [TENANT, last7Dates],
    );
    const att7 = new Map(att7R.rows.map((x) => [x.emp_id, Number(x.days)]));

    // 5) 技能（statWorkerDaily 近 90 天，按工序 code 分钟数）
    const skillR = await client.query<{ wc: string; code: string; mins: string; days: string }>(
      `select r.doc->>'workerCode' wc, tp->>'code' code,
              sum((tp->>'minutes')::numeric)::text mins,
              count(distinct r.doc->>'date')::text days
         from records_data r, jsonb_array_elements(r.doc->'processes') tp
        where r.tenant_id = $1::uuid and r.kind = 'statWorkerDaily'
          and r.doc->>'date' >= $2::text
        group by 1,2`,
      [TENANT, since90],
    );
    const skillByCode = new Map<string, Map<string, number>>();
    for (const r of skillR.rows) {
      if (!skillByCode.has(r.wc)) skillByCode.set(r.wc, new Map());
      skillByCode.get(r.wc)!.set(String(r.code), Number(r.mins));
    }

    // 6) 产出节拍（produceFinishDetails 近 90 天单人报工：quantity / workHour）
    const rateR = await client.query<{ wname: string; code: string; qty: string; wh: string }>(
      `select btrim(doc->>'workers') wname, doc->>'gydm' code,
              sum(coalesce((doc->>'quantity')::numeric, 0))::text qty,
              sum(coalesce(nullif(doc->>'workHour','')::numeric, 0))::text wh
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.produceFinishDetails'
          and left(doc->>'finishDate', 10) >= $2::text
          and coalesce(nullif(doc->>'workHour','')::numeric, 0) > 0
          and coalesce((doc->>'quantity')::numeric, 0) > 0
          and doc->>'workers' is not null and doc->>'workers' <> '' and doc->>'workers' not like '%,%'
        group by 1,2`,
      [TENANT, since90],
    );
    const rateByWorkerCode = new Map<string, number>(); // `${name}|${code}` → pcs/h
    const rateByCodeAgg = new Map<string, { qty: number; wh: number }>();
    const rateByWorkerAgg = new Map<string, { qty: number; wh: number }>();
    for (const r of rateR.rows) {
      const qty = Number(r.qty);
      const wh = Number(r.wh);
      if (wh <= 0 || qty <= 0) continue;
      rateByWorkerCode.set(`${r.wname}|${r.code}`, qty / wh);
      const c = rateByCodeAgg.get(r.code) || { qty: 0, wh: 0 };
      c.qty += qty; c.wh += wh;
      rateByCodeAgg.set(r.code, c);
      const w = rateByWorkerAgg.get(r.wname) || { qty: 0, wh: 0 };
      w.qty += qty; w.wh += wh;
      rateByWorkerAgg.set(r.wname, w);
    }
    const codeMedianRate = new Map<string, number>();
    for (const [code, v] of rateByCodeAgg) if (v.wh > 0) codeMedianRate.set(code, v.qty / v.wh);
    const workerOverallRate = new Map<string, number>();
    for (const [name, v] of rateByWorkerAgg) if (v.wh > 0) workerOverallRate.set(name, v.qty / v.wh);
    const globalMedianRate = median([...codeMedianRate.values()]) || 0;

    // 7) 工序 → 班组归属（近 90 天报工：同一工序在哪个班组出现最多）
    const opTeamR = await client.query<{ code: string; team: string; n: string }>(
      `select ot.code, t.name team, count(*)::text n
         from labor_entry le
         join production_report pr on pr.id = le.report_id and pr.tenant_id = le.tenant_id
         join work_operation wo on wo.id = pr.work_operation_id and wo.tenant_id = le.tenant_id
         join operation_type ot on ot.tenant_id = le.tenant_id and ot.code ~ '^[0-9]+$' and ot.code::int = wo.sequence_no - 1
         join team t on t.id = pr.team_id
        where le.tenant_id = $1::uuid and le.starts_at::date >= $2::date
        group by 1,2`,
      [TENANT, since90],
    );
    const opTeamBest = new Map<string, { team: string; n: number }>();
    for (const r of opTeamR.rows) {
      const cur = opTeamBest.get(r.code);
      const n = Number(r.n);
      if (!cur || n > cur.n) opTeamBest.set(r.code, { team: r.team, n });
    }

    // 8) 组装花名册
    const roster = rosterR.rows.map((e) => {
      const tb = teamBest.get(e.emp_id);
      let team = tb ? { id: tb.id, name: tb.name, code: tb.code } : null;
      let teamSource = 'labor_report';
      if (!team) {
        const fb = teamByName.get(DEPT_FALLBACK_TEAM[e.dept] || '');
        team = fb || { id: '', name: DEPT_FALLBACK_TEAM[e.dept] || '未分组', code: '' };
        teamSource = 'dept_fallback';
      }
      const days7 = att7.get(e.emp_id) || 0;
      return {
        employeeId: e.emp_id,
        employeeCode: e.code,
        employeeName: e.name,
        department: e.dept,
        position: e.pos,
        teamId: team.id,
        teamName: team.name,
        teamCode: team.code,
        teamSource,
        shift: shiftByEmp.get(e.emp_id) || '白班',
        days7,
        mustSchedule: days7 >= 7,
        skills: skillByCode.get(e.code) || new Map<string, number>(),
        rateByCode: new Map<string, number>(),
        overallRate: workerOverallRate.get(e.name) || 0,
      };
    });

    // 9) 订单池（2026-12-15 正向口径：客户订单确认 zt=05 → 三段 A 在制未完 / B 已产未发(不排) / C 未进车间）
    //    详见 tasknet/补充检查…/调研-排期池正向口径与老库完工回写链路-20261215.md
    const windowFrom = addDays(baseDate, -60); // 逾期 ≤60 天纳入
    // 9a) 客户订单行（确认单）：wf 单号、产品、订货/实发/换算支数、行交期
    const nrR = await client.query<{
      wf: string; cp: string; cx: string; dh: string; sj: string; hs: string; due: string; pmno: string | null;
    }>(
      `with ml as (select btrim(doc->>'wfddbh') wf, doc->>'zt' zt from records_data where tenant_id = $1::uuid and kind = 'legacy.full.khddml')
       select nr.wf, nr.cp, nr.cx, nr.dh, nr.sj, nr.hs, nr.due, nr.pmno
         from (
           select btrim(doc->>'wfddbh') wf, btrim(doc->>'cpdm') cp, btrim(doc->>'cx') cx,
                  coalesce(nullif(doc->>'dhsl','')::numeric,0) dh,
                  coalesce(nullif(doc->>'sjfhsl','')::numeric,0) sj,
                  coalesce(nullif(doc->>'hssl','')::numeric,0) hs,
                  left(doc->>'jhsj',10) due, btrim(doc->>'pmno') pmno
             from records_data where tenant_id = $1::uuid and kind = 'legacy.full.khddnr'
         ) nr
         join ml on ml.wf = nr.wf and ml.zt = '05'
        where nr.due >= $2::text and nr.due <= $3::text   -- 窗口 [base-60d, 未来]；1900 脏交期与 >未来的排除
          and nr.dh > 0 and nr.dh > nr.sj                   -- 未发余量>0（sjfhsl null=从未发货，视为 0；dh=0 不排）
        order by nr.due asc, nr.wf asc, nr.cx asc
        limit 14000`,
      [TENANT, windowFrom, '2999-12-31'],
    );
    // 9a-2) 浮层勾选（PICK）：只保留勾选的行（wf#cx 或整单 wf）；勾选到的 B 段也按未发余量补排
    let poolRows = nrR.rows;
    let pickActive = false;
    if (PICK) {
      const pr = await client.query<{ doc: { orderIds?: string[] } }>(
        `select doc from records_data
          where tenant_id = $1::uuid and kind = 'schedulePoolPick' and key = $2 limit 1`,
        [TENANT, PICK],
      );
      const ids = Array.isArray(pr.rows[0]?.doc?.orderIds) ? pr.rows[0]!.doc.orderIds! : [];
      if (!ids.length) throw new Error(`schedulePoolPick key=${PICK} 无勾选订单`);
      const lineKeys = new Set(ids.filter((x) => x.includes('#')).map((x) => x.trim()));
      const wfs = new Set(ids.filter((x) => !x.includes('#')).map((x) => x.trim()));
      poolRows = poolRows.filter((o) => lineKeys.has(`${o.wf}#${o.cx}`) || wfs.has(o.wf));
      pickActive = true;
      if (!poolRows.length) throw new Error(`schedulePoolPick key=${PICK} 勾选 ${ids.length} 条，池内命中 0 行`);
    }
    // 9b) 排产侧完工回写（khddPmDetails，产品列是 cpdm；wlxhPmPrjCata 才是 wlxh）：A 段未完项目 / B 段已完键
    const pmOpenR = await client.query<{
      cp: string; q: string; ywg: string; prj: string; gy: string;
    }>(
      `select btrim(doc->>'cpdm') cp, coalesce(nullif(doc->>'ypcsl','')::numeric,0) q,
              coalesce(nullif(doc->>'ywgsl','')::numeric,0) ywg, btrim(doc->>'prjNo') prj, btrim(doc->>'gydm') gy
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.khddPmDetails'
          and coalesce(nullif(doc->>'ypcsl','')::numeric,0) > 0
          and coalesce(nullif(doc->>'ywgsl','')::numeric,0) < coalesce(nullif(doc->>'ypcsl','')::numeric,0)`,
      [TENANT],
    );
    // A 段匹配键：(cpdm, ypcsl)；同键多行（多工序）按项目聚合余量
    const openByProductQty = new Map<string, { remain: number; prjs: string[] }>();
    for (const p of pmOpenR.rows) {
      const k = `${p.cp}|${p.q}`;
      const cur = openByProductQty.get(k) || { remain: 0, prjs: [] };
      if (!cur.prjs.includes(p.prj)) {
        // remain 按 prj 首行的 ypcsl−ywgsl 取（同项目多工序行 ypcsl 相同）；项目余量=总量−总完工
        cur.prjs.push(p.prj);
      }
      openByProductQty.set(k, cur);
    }
    // 项目级余量（ypcsl−ywgsl 按项目首工序行 = 项目总量口径）
    const prjRemain = new Map<string, number>();
    const prjTotal = new Map<string, { ypc: number; ywg: number }>();
    for (const p of pmOpenR.rows) {
      if (!prjTotal.has(p.prj)) prjTotal.set(p.prj, { ypc: Number(p.q), ywg: Number(p.ywg) });
      const t = prjTotal.get(p.prj)!;
      t.ywg = Math.max(t.ywg, Number(p.ywg)); // 工序行 ypcsl 相同，ywgsl 取最大行口径近似
    }
    for (const [prj, t] of prjTotal) prjRemain.set(prj, Math.max(0, t.ypc - t.ywg));
    // 已完成项目键集合（B 段：同键存在已完项目 → 该行视为已产未发）
    const pmDoneR = await client.query<{ cp: string; q: string }>(
      `select btrim(doc->>'cpdm') cp, coalesce(nullif(doc->>'ypcsl','')::numeric,0)::text q
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.khddPmDetails'
          and coalesce(nullif(doc->>'ypcsl','')::numeric,0) > 0
          and coalesce(nullif(doc->>'ywgsl','')::numeric,0) >= coalesce(nullif(doc->>'ypcsl','')::numeric,0)`,
      [TENANT],
    );
    const doneKeys = new Set(pmDoneR.rows.map((r) => `${r.cp}|${r.q}`));
    // 9c) 工序路线：A 段用项目自身工序；B/C 段按产品标准路线 produceRoadMap 展开（窗口产品 212/212 有路线）
    const roadR = await client.query<{
      wl: string; pmno: string | null; gy: string; cx: string | null;
    }>(
      `select btrim(doc->>'wlxh') wl, btrim(doc->>'pmno') pmno, btrim(doc->>'gydm') gy, doc->>'gycx' cx
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.produceRoadMap'
        order by btrim(doc->>'wlxh'), (coalesce(doc->>'gycx','0')::int)`,
      [TENANT],
    );
    // 路线按 (wlxh[,pmno]) 分组：优先匹配 (wl,pmno)，退而 (wl, normalPmno≈空)
    const roadByWlPm = new Map<string, string[]>();
    const roadByWlAny = new Map<string, string[]>();
    for (const r of roadR.rows) {
      const gy = String(r.gy ?? '');
      if (!gy) continue;
      if (r.pmno && r.pmno !== 'normalPmno') {
        const k = `${r.wl}|${r.pmno}`;
        roadByWlPm.set(k, [...(roadByWlPm.get(k) || []), gy]);
      }
      roadByWlAny.set(r.wl, [...(roadByWlAny.get(r.wl) || []), gy]);
    }
    // A 段项目工序明细（khddPmDetails 每项目多行工序）→ (prj, gy) 计划/完工
    const pmOpsR = await client.query<{ prj: string; gy: string; q: string; ywg: string }>(
      `select btrim(doc->>'prjNo') prj, btrim(doc->>'gydm') gy,
              coalesce(nullif(doc->>'ypcsl','')::numeric,0) q,
              coalesce(nullif(doc->>'ywgsl','')::numeric,0) ywg
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.khddPmDetails'
          and btrim(doc->>'prjNo') = any($2::text[])`,
      [TENANT, [...new Set(pmOpenR.rows.map((r) => r.prj))]],
    );
    const opsByPrj = new Map<string, Array<{ gy: string; remain: number }>>();
    for (const o of pmOpsR.rows) {
      const remain = Number(o.q) - Number(o.ywg);
      if (remain <= 0) continue;
      opsByPrj.set(o.prj, [...(opsByPrj.get(o.prj) || []), { gy: String(o.gy), remain }]);
    }
    interface Task {
      id: string;
      orderId: string;
      orderNo: string;
      dueAt: string | null;
      priority: number;
      seqNo: number;
      opCode: string;
      opName: string;
      qty: number;
      remain: number;
      seg: 'A' | 'C';
      prevRemain: () => number;
    }
    interface OrderState { orderId: string; orderNo: string; dueAt: string | null; priority: number; seg: 'A' | 'B' | 'C'; ops: Array<{ seqNo: number; opCode: string | null; qty: number; remain: number }> }
    const orderStates: OrderState[] = [];
    let poolQty = 0;
    let segAOrders = 0, segBOrders = 0, segCOrders = 0;
    interface PoolLine { wf: string; cp: string; cx: string; due: string; seg: 'A'|'B'|'C'; qty: number; ops: Array<{ gy: string; remain: number }> | null }
    for (const o of poolRows) {
      const dh = Number(o.dh), sj = Number(o.sj), hs = Number(o.hs);
      const key = `${o.cp}|${hs}`;
      const openHit = openByProductQty.get(key);
      let seg: 'A' | 'B' | 'C';
      let qtyPieces: number; // 任务量（支）
      let opCodes: Array<{ gy: string; remain: number }> | null = null;
      if (openHit && openHit.prjs.length) {
        seg = 'A';
        segAOrders++;
        // A 段量：该项目组的剩余总量（按 prjRemain 汇总）
        qtyPieces = openHit.prjs.reduce((s, p) => s + (prjRemain.get(p) || 0), 0);
        const prj = openHit.prjs[0];
        opCodes = opsByPrj.get(prj) || null;
      } else if (doneKeys.has(key)) {
        seg = 'B';
        segBOrders++;
        // 默认不排；浮层主动勾选的 B 段按未发余量补排
        const ratio = dh > 0 && hs > 0 ? hs / dh : (hs > 0 ? 1 : 0);
        qtyPieces = pickActive ? Math.round((dh - sj) * ratio) : 0;
      } else {
        seg = 'C';
        // 余量换算支数：余量(kg) × hssl/dhsl（dh=0 时用 hs 兜底）
        const ratio = dh > 0 && hs > 0 ? hs / dh : (hs > 0 ? 1 : 0);
        qtyPieces = Math.round((dh - sj) * ratio);
        segCOrders++;
      }
      if ((seg === 'B' && !pickActive) || qtyPieces <= 0) continue; // B 段默认不排；换算失败跳过
      // 工序序列：A 有明细用明细；否则按产品标准路线（先 pmno 精确后 any）
      let seq = opCodes;
      if (!seq || !seq.length) {
        const byPm = o.pmno ? roadByWlPm.get(`${o.cp}|${o.pmno}`) : null;
        seq = (byPm && byPm.length ? byPm : roadByWlAny.get(o.cp) || []).map((gy) => ({ gy, remain: qtyPieces }));
      }
      const ops = seq
        .map((x) => x.gy)
        .filter((gy) => gy && opName.has(String(gy)))
        .map((gy, i) => ({ seqNo: i + 1, opCode: gy, qty: qtyPieces, remain: 0 }));
      if (!ops.length) continue;
      for (const x of ops) x.remain = x.qty;
      orderStates.push({
        orderId: `khdd:${o.wf}#${o.cx}`, orderNo: o.wf,
        dueAt: o.due, priority: 0, seg,
        ops: ops as OrderState['ops'],
      });
      poolQty += ops.reduce((s, x) => s + x.qty, 0);
      if (orderStates.length >= 12000 || poolQty > 20_000_000) break;
    }
    // 平铺为任务数组（EDD 序：订单顺序 + 工序顺序）
    const tasks: Task[] = [];
    for (const os of orderStates) {
      os.ops.forEach((op, idx) => {
        tasks.push({
          id: `${os.orderNo}#${op.seqNo}`,
          orderId: os.orderId, orderNo: os.orderNo, dueAt: os.dueAt, priority: os.priority,
          seqNo: op.seqNo, opCode: op.opCode!, opName: opName.get(String(op.opCode))!,
          qty: op.qty, remain: op.qty, seg: os.seg,
          prevRemain: () => os.ops.slice(0, idx).reduce((s, x) => s + x.remain, 0),
        });
      });
    }
    const taskStats = {
      orders: orderStates.length,
      tasks: tasks.length,
      qtyTotal: Math.round(tasks.reduce((s, t) => s + t.qty, 0)),
      segment: { a: segAOrders, b: segBOrders, c: segCOrders },
      source: 'khddml(zt=05) x khddnr 正向三段口径（A在制未完/B已产未发不排/C未进车间）',
    };

    // 10) 逐日排班（worker-driven，确定性）
    // 可排员工每天 8h；班次窗口内顺序排块。全勤（7/7）排在最前 → 必排；同班组工序优先，必要时跨班组借调（标 borrow）。
    const rosterSorted = [...roster].sort((a, b) =>
      Number(b.mustSchedule) - Number(a.mustSchedule) || b.days7 - a.days7 || a.employeeCode.localeCompare(b.employeeCode),
    );

    interface Assignment {
      id: string; date: string; shift: string; shiftStart: string; shiftEnd: string;
      team: string; teamCode: string; employeeId: string; employeeCode: string; employeeName: string;
      orderId: string; orderNo: string; dueAt: string | null; priority: number;
      seqNo: number; opCode: string; opName: string; qty: number; hours: number;
      start: string; end: string; rate: number; rateSource: string; skillMinutes: number;
      borrow: boolean; mustSchedule: boolean;
    }
    const planDays: Array<{ date: string; assignments: Assignment[]; summary: Record<string, unknown> }> = [];

    const rateFor = (w: typeof roster[number], opCode: string): { rate: number; source: string } | null => {
      const hasSkill = w.skills.has(opCode);
      if (hasSkill) {
        const personal = rateByWorkerCode.get(`${w.employeeName}|${opCode}`);
        if (personal && personal > 0) return { rate: personal, source: 'personal_op' };
        if (w.overallRate > 0) return { rate: w.overallRate, source: 'personal_all' };
      }
      const cm = codeMedianRate.get(opCode);
      if (cm && cm > 0) return { rate: cm, source: hasSkill ? 'op_median' : 'team_generic' };
      if (globalMedianRate > 0) return { rate: globalMedianRate, source: 'factory_median' };
      return null;
    };
    // 预计算每人每个（有技能的）工序的节拍
    for (const w of roster) {
      for (const code of w.skills.keys()) {
        const r = rateFor(w, String(code));
        if (r) w.rateByCode.set(String(code), r.rate);
      }
    }

    // 任务游标：按顺序扫，优先取前面尚未排满且可排（前道已排完）的任务
    const frozenPrev = new Map<OrderState, number[]>();
    for (const date of dates) {
      const assignments: Assignment[] = [];
      const skippedNoSkill = new Map<string, number>();
      const dayTeamHours = new Map<string, number>();
      // 四轮（确定性、优先级从高到低）：
      //   0 本班组 + 有该工序近期报工技能
      //   1 本班组 + 无技能记录（按工序全厂中位节拍安排，标 skillMinutes=0）
      //   2 跨班组借调（有技能）
      //   3 跨班组兜底（仅全勤必排者用，标 borrow）
      const passes: Array<{ borrow: boolean; skilled: boolean; onlyMust?: boolean }> = [
        { borrow: false, skilled: true },
        { borrow: false, skilled: false },
        { borrow: true, skilled: true },
        { borrow: true, skilled: false, onlyMust: true },
      ];
      for (const w of rosterSorted) {
        let remH = SHIFT_HOURS;
        let cursor = SHIFT_START[w.shift] ?? 8;
        for (const pass of passes) {
          if (remH <= 0.01) break;
          if (pass.onlyMust && !w.mustSchedule) continue;
          if (pass.onlyMust && assignments.some((a) => a.employeeId === w.employeeId)) continue;
          for (let ti = 0; ti < tasks.length && remH > 0.01; ti++) {
            const t = tasks[ti];
            if (t.remain <= 0) continue;
            const hasSkill = w.skills.has(t.opCode);
            if (hasSkill !== pass.skilled) continue;
            // 2026-12-15：老库订单全 draft、无在制/完工状态，工序前置无法证实；
            // 本版按工序任务独立排入（同订单按 sequence_no 顺序优先取），不做硬前置。
            const opTeam = opTeamBest.get(t.opCode)?.team;
            const sameTeam = !opTeam || opTeam === w.teamName;
            if (sameTeam !== !pass.borrow) continue;
            const rateInfo = rateFor(w, t.opCode);
            if (!rateInfo || rateInfo.rate <= 0) { skippedNoSkill.set(t.opCode, (skippedNoSkill.get(t.opCode) || 0) + 1); continue; }
            const rate = rateInfo.rate;
            // 分配数量：尽量用满剩余工时；单块不超过任务剩余量
            let chunkH = Math.min(remH, SHIFT_HOURS - (cursor - (SHIFT_START[w.shift] ?? 8)));
            if (chunkH <= 0.01) break;
            let chunkQty = Math.floor(chunkH * rate);
            if (chunkQty <= 0) continue;
            if (chunkQty > t.remain) {
              chunkQty = t.remain;
              chunkH = chunkQty / rate;
            }
            // 至少 0.5h（避免碎片），除非任务本身更小
            if (chunkH < 0.5 && t.remain > Math.floor(0.5 * rate)) continue;
            const start = cursor;
            const end = Math.min(24, start + chunkH);
            const realH = Math.round((end - start) * 100) / 100;
            if (realH <= 0) continue;
            assignments.push({
              id: `${date}|${w.employeeCode}|${assignments.length + 1}`,
              date, shift: w.shift,
              shiftStart: hhmm(SHIFT_START[w.shift] ?? 8), shiftEnd: hhmm(((SHIFT_START[w.shift] ?? 8) + SHIFT_HOURS)),
              team: w.teamName, teamCode: w.teamCode,
              employeeId: w.employeeId, employeeCode: w.employeeCode, employeeName: w.employeeName,
              orderId: t.orderId, orderNo: t.orderNo, dueAt: t.dueAt, priority: t.priority,
              seqNo: t.seqNo, opCode: t.opCode, opName: t.opName,
              qty: chunkQty, hours: realH,
              start: hhmm(start), end: hhmm(end),
              rate: Math.round(rate * 10) / 10,
              rateSource: rateInfo.source,
              skillMinutes: Math.round(w.skills.get(t.opCode) || 0),
              borrow: pass.borrow, mustSchedule: w.mustSchedule,
            });
            t.remain -= chunkQty;
            remH = Math.round((remH - realH) * 100) / 100;
            cursor = end;
            dayTeamHours.set(w.teamName, (dayTeamHours.get(w.teamName) || 0) + realH);
          }
        }
      }
      // 当日汇总
      const mustWorkers = roster.filter((w) => w.mustSchedule);
      const mustIds = new Set(assignments.map((a) => a.employeeId));
      const workedIds = new Set(assignments.map((a) => a.employeeId));
      const hours = assignments.reduce((s, a) => s + a.hours, 0);
      const summary = {
        date,
        assignments: assignments.length,
        workersWorked: workedIds.size,
        rosterWorkers: roster.length,
        loadHours: Math.round(hours * 10) / 10,
        capacityHours: roster.length * SHIFT_HOURS,
        ordersTouched: new Set(assignments.map((a) => a.orderId)).size,
        qtyPlanned: assignments.reduce((s, a) => s + a.qty, 0),
        borrowAssignments: assignments.filter((a) => a.borrow).length,
        mustScheduleWorkers: mustWorkers.length,
        mustScheduleWorked: mustWorkers.filter((w) => mustIds.has(w.employeeId)).length,
        mustScheduleMissed: mustWorkers.filter((w) => !mustIds.has(w.employeeId)).map((w) => `${w.employeeCode} ${w.employeeName}`),
        byTeamHours: Object.fromEntries([...dayTeamHours.entries()].sort((a, b) => b[1] - a[1])),
        skippedNoRateOps: Object.fromEntries([...skippedNoSkill.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)),
      };
      planDays.push({ date, assignments, summary });
    }

    const runDoc = {
      ruleVersion: RULE_VERSION,
      baseDate,
      dates,
      generatedAt: new Date().toISOString(),
      roster: {
        workers: roster.length,
        teamSource: {
          labor_report: roster.filter((w) => w.teamSource === 'labor_report').length,
          dept_fallback: roster.filter((w) => w.teamSource === 'dept_fallback').length,
        },
        shift: { 白班: roster.filter((w) => w.shift === '白班').length, 中班: roster.filter((w) => w.shift === '中班').length },
        mustSchedule7of7: roster.filter((w) => w.mustSchedule).length,
        last7Dates,
        byTeam: Object.fromEntries(
          [...new Set(roster.map((w) => w.teamName))].sort().map((tn) => [tn, roster.filter((w) => w.teamName === tn).length]),
        ),
      },
      leaveData: {
        available: false,
        note: '库内无请假/考勤表（attendance_entry 0 行、无 leave 类表与 kind）：未来 7 天请假记录视为空，全勤 7/7 者一律安排。',
      },
      pool: taskStats,
      days: planDays.map((p) => ({ date: p.date, summary: p.summary })),
    };

    if (OUT) {
      writeFileSync(OUT, JSON.stringify({ run: runDoc, planDays }, null, 1), 'utf8');
      console.log(`[dry-run/out] ${OUT}`);
    }
    console.log(JSON.stringify(runDoc, null, 1));

    if (!DRY) {
      await client.query('begin');
      try {
        for (const p of planDays) {
          const doc = {
            date: p.date,
            ruleVersion: RULE_VERSION,
            baseDate,
            generatedAt: runDoc.generatedAt,
            summary: p.summary,
            assignments: p.assignments,
          };
          await client.query(
            `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
             values ($1::uuid, 'schedulePlanDay', $2, $3::jsonb, 1, now(), now())
             on conflict (tenant_id, kind, key)
             do update set doc = excluded.doc, version = records_data.version + 1, updated_at = now()`,
            [TENANT, p.date, JSON.stringify(doc)],
          );
        }
        await client.query(
          `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
           values ($1::uuid, 'schedulePlanRun', $2, $3::jsonb, 1, now(), now())
           on conflict (tenant_id, kind, key)
           do update set doc = excluded.doc, version = records_data.version + 1, updated_at = now()`,
          [TENANT, `${startDate}_${DAYS}d`, JSON.stringify(runDoc)],
        );
        await client.query('commit');
        console.log(`[stored] schedulePlanDay × ${planDays.length}（${dates[0]} ~ ${dates[dates.length - 1]}）`);
      } catch (e) {
        await client.query('rollback');
        throw e;
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
