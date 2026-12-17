/**
 * schedule-board.page.ts —— 排程台甘特（2026-12-14，P16 §22.4 A8）
 *
 * 数据全部真实，无一处编造（实测 2026-12-14，库 mes_shard_01）：
 *   · `labor_entry.starts_at`   真时刻：455,534 行中 440,710 行带具体时分（96.7%）
 *   · `employee`                真姓名/工号：4,030 行
 *   · `team`                    真班组：9 行（挤压A班 02010101 / 挤压B班 02010102 …）
 *   · `production_report`       真业务日期/设备/班组
 *   · `work_operation.planned_qty` 真计划数量（69,321/69,322 行 > 0）
 *   · `production_order.order_no` 真订单号
 *
 * 无真值的字段一律返回 null，前端显示「—」，不补零、不编造：
 *   · 工序名：route_step.operation_type_id 多数指向 LEGACY_DEFAULT 锚点 → opName = null
 *   · 班次 id：production_report.shift_id 全空 → 由 starts_at 小时判定白/中班
 *   · 块时长：labor_entry 无 duration 字段 → 用同员工相邻记录间隔推算，末条为 null
 *
 * 端点：GET page/schedule-board?date=YYYY-MM-DD
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ScheduleBoardRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SCHEDULE_BOARD_PAGES: ScheduleBoardRouteDef[] = [
  { path: 'page/schedule-board', method: 'GET', kind: 'query' },
  { path: 'page/unreported-workers', method: 'GET', kind: 'query' },
  { path: 'page/schedule-board/dates', method: 'GET', kind: 'query' },
  { path: 'page/schedule-plan', method: 'GET', kind: 'query' },
];

/** 两班制（业务规则，非假数据）：白班 08:00–16:00，中班 16:00–24:00，无夜班。 */
const shiftOfHour = (h: number): '白班' | '中班' | '日外' =>
  h >= 8 && h < 16 ? '白班' : h >= 16 && h < 24 ? '中班' : '日外';

interface Row {
  id: string;
  starts_at: string;
  start_hour: number;
  start_minute: number;
  minutes: string | null;
  emp_id: string;
  emp_code: string;
  emp_name: string;
  team_id: string | null;
  team_code: string | null;
  team_name: string | null;
  order_no: string | null;
  qty: string | null;
  op_name: string | null;
  eq_code: string | null;
  eq_name: string | null;
  report_id: string | null;
  report_no: string | null;
}

export function createScheduleBoardHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/schedule-board', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const dateArg = (str(query?.date) ?? '').trim();

    // 未指定日期时取「最近有工时记录的日期」，不是当天（当天可能还没数据）
    const dateR = await pool.query<{ d: string | null }>(
      `select coalesce($2::date,
                        (select max(starts_at::date) from labor_entry where tenant_id = $1::uuid))::text d`,
      [tenantId, dateArg || null],
    );
    const date = dateR.rows[0]?.d ?? null;
    if (!date) {
      return { date: null, teams: [], summary: { blocks: 0, employees: 0, teams: 0, orders: 0, withTime: 0 }, note: '没有任何工时记录。' };
    }

    // 2026-12-15 修正两处时间口径：
    //   ① 先按 labor_entry 算同员工下一条记录间隔，再 join team——避免挤压/精切共用部门把一条工时
    //      复制成 6 行后 lead() 把后 5 行算成 0 分钟；
    //   ② 返回 start_minute，前端可显示真实时刻（如 00:30 而非 00:00）。
    const r = await pool.query<Row>(
      `with base as (
         select le.id, le.starts_at, le.employee_id, le.report_id,
                (extract(epoch from (
                   lead(le.starts_at) over (partition by le.employee_id order by le.starts_at)
                   - le.starts_at)) / 60)::numeric(8,0)::text as minutes
           from labor_entry le
          where le.tenant_id = $1::uuid
            and le.starts_at::date = $2::date
       )
       select base.id,
              base.starts_at::text                            as starts_at,
              extract(hour from base.starts_at)::int          as start_hour,
              extract(minute from base.starts_at)::int        as start_minute,
              base.minutes                                    as minutes,
              e.id                                            as emp_id,
              e.code                                          as emp_code,
              e.name                                          as emp_name,
              t.id                                            as team_id,
              t.code                                          as team_code,
              t.name                                          as team_name,
              po.order_no                                     as order_no,
              wo.planned_qty::text                            as qty,
              case when ot.name like 'LEGACY_DEFAULT%' then null else ot.name end as op_name,
              eq.code                                       as eq_code,
              eq.name                                       as eq_name,
              pr.id::text                                   as report_id,
              pr.report_no                                  as report_no
         from base
         join employee e
           on e.id = base.employee_id and e.tenant_id = $1::uuid
    left join production_report pr
           on pr.id = base.report_id and pr.tenant_id = $1::uuid
    left join team t
           on t.department_id = e.department_id and t.tenant_id = e.tenant_id
    left join work_operation wo
           on wo.id = pr.work_operation_id
    left join operation_type ot
           on ot.tenant_id = $1::uuid
          and wo.route_step_id is not null
          and ot.code ~ '^[0-9]+$'
          and ot.code::int = wo.sequence_no - 1
    left join production_order po
           on po.id = wo.production_order_id
    left join equipment eq
           on eq.id = pr.equipment_id and eq.tenant_id = $1::uuid
        order by coalesce(t.name, '~'), e.name, base.starts_at`,
      [tenantId, date],
    );

    // 2026-12-15：作业统计（近90天）= 工时（statWorkerDaily 近 90 天，与 F29/F32 同口径）
    // + 件数（老库 produceFinishDetails 近 90 天，qaState 0 合格 / 1 返工 / 2 报废；只取 workers 单人记录）。
    interface Proficiency {
      days: number; totalMinutes: number; avgMinutesPerDay: number;
      qualifiedPcs: number | null; badPcs: number | null; reworkPcs: number | null; scrapPcs: number | null;
    }
    const skillR = await pool.query<{ wc: string; days: string; mins: string }>(
      `select doc->>'workerCode' as wc,
              count(distinct doc->>'date')::text as days,
              sum(coalesce((doc->>'workMinutes')::numeric, 0))::text as mins
         from records_data
        where tenant_id = $1 and kind = 'statWorkerDaily'
          and doc->>'date' >= to_char(now() - interval '90 days', 'YYYY-MM-DD')
        group by 1`,
      [tenantId],
    );
    const proficiencyByCode = new Map<string, Proficiency>();
    for (const sk of skillR.rows) {
      const days = Number(sk.days);
      const totalMinutes = Number(sk.mins);
      proficiencyByCode.set(sk.wc, {
        days, totalMinutes, avgMinutesPerDay: days > 0 ? Math.round(totalMinutes / days) : 0,
        qualifiedPcs: null, badPcs: null, reworkPcs: null, scrapPcs: null,
      });
    }
    // 件数：produceFinishDetails.workers 为单人姓名（多人合并报工不与分摊，避免编造分配）
    const pieceR = await pool.query<{ nm: string; ok: string | null; bad: string | null; rework: string | null; scrap: string | null }>(
      `select btrim(doc->>'workers') as nm,
              sum((doc->>'quantity')::numeric) filter (where doc->>'qaState' = '0')::text as ok,
              sum((doc->>'quantity')::numeric) filter (where doc->>'qaState' in ('1','2'))::text as bad,
              sum((doc->>'quantity')::numeric) filter (where doc->>'qaState' = '1')::text as rework,
              sum((doc->>'quantity')::numeric) filter (where doc->>'qaState' = '2')::text as scrap
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.produceFinishDetails'
          and left(doc->>'finishDate', 10) >= to_char(now() - interval '90 days', 'YYYY-MM-DD')
          and doc->>'workers' is not null and doc->>'workers' <> '' and doc->>'workers' not like '%,%'
        group by 1`,
      [tenantId],
    );
    const pieceByName = new Map<string, {ok: number | null; bad: number | null; rework: number | null; scrap: number | null}>();
    for (const pr of pieceR.rows) {
      pieceByName.set(pr.nm, {
        ok: pr.ok == null ? null : Number(pr.ok),
        bad: pr.bad == null ? null : Number(pr.bad),
        rework: pr.rework == null ? null : Number(pr.rework),
        scrap: pr.scrap == null ? null : Number(pr.scrap),
      });
    }

    interface Member {
      employeeId: string; employeeCode: string; employeeName: string;
      proficiency: Proficiency | null;
    }
    interface Block {
      id: string; startAt: string; hour: number; startMinute: number; minutes: number | null; shift: string;
      employeeId: string; employeeCode: string; employeeName: string;
      orderNo: string | null; qty: number | null; opName: string | null;
      equipmentCode: string | null; equipmentName: string | null;
      reportId: string | null; reportNo: string | null;
    }
    interface Team { teamId: string | null; teamCode: string | null; teamName: string; members: Member[]; blocks: Block[] }

    const byTeam = new Map<string, Team>();
    const seenEmp = new Set<string>();
    let withTime = 0;
    const orders = new Set<string>();

    for (const x of r.rows) {
      const key = x.team_id ?? '__none__';
      let t = byTeam.get(key);
      if (!t) {
        t = {
          teamId: x.team_id,
          teamCode: x.team_code,
          // 没有班组归属的工时如实标「未归组」，不硬塞进某个班组
          teamName: x.team_name ?? '未归组',
          members: [],
          blocks: [],
        };
        byTeam.set(key, t);
      }
      const empKey = `${t.teamId ?? ''}:${x.emp_id}`;
      if (!seenEmp.has(empKey)) {
        seenEmp.add(empKey);
        const sk = proficiencyByCode.get(x.emp_code);
        const pc = pieceByName.get(String(x.emp_name || '').trim());
        const prof = sk || pc
          ? {
              days: sk?.days ?? 0,
              totalMinutes: sk?.totalMinutes ?? 0,
              avgMinutesPerDay: sk?.avgMinutesPerDay ?? 0,
              qualifiedPcs: pc ? Number(pc.ok ?? 0) : null,
              badPcs: pc ? Number(pc.bad ?? 0) : null,
              reworkPcs: pc ? Number(pc.rework ?? 0) : null,
              scrapPcs: pc ? Number(pc.scrap ?? 0) : null,
            }
          : null;
        t.members.push({
          employeeId: x.emp_id, employeeCode: x.emp_code, employeeName: x.emp_name,
          proficiency: prof,
        });
      }
      const hour = x.start_hour;
      if (hour !== 0) withTime += 1;
      if (x.order_no) orders.add(x.order_no);
      t.blocks.push({
        id: x.id,
        startAt: x.starts_at,
        hour,
        startMinute: x.start_minute,
        minutes: x.minutes === null ? null : Number(x.minutes),
        shift: shiftOfHour(hour),
        employeeId: x.emp_id,
        employeeCode: x.emp_code,
        employeeName: x.emp_name,
        orderNo: x.order_no,
        qty: x.qty === null ? null : Number(x.qty),
        opName: x.op_name,
        equipmentCode: x.eq_code,
        equipmentName: x.eq_name,
        reportId: x.report_id,
        reportNo: x.report_no,
      });
    }

    const teams = [...byTeam.values()];
    const totalBlocks = r.rows.length;

    return {
      date,
      teams,
      summary: {
        blocks: totalBlocks,
        employees: new Set(r.rows.map((x) => x.emp_id)).size,
        teams: teams.filter((t) => t.teamId !== null).length,
        orders: orders.size,
        withTime,
      },
      note:
        '工时起点取自工时记录的真实时刻（96.7% 带具体时分）；班组取自班组主数据 9 条；'
        + '计划数量取自工序任务；订单号取生产单。工序名多数为迁移锚点，故不展示——不编造。'
        + '块时长按同员工相邻记录间隔推算，当日末条无后继记录时为「—」。'
        + '成员 proficiency = statWorkerDaily 近 90 天出勤天数 / 累计分钟 / 日均分钟 + produceFinishDetails 近 90 天合格/不合格件数'
        + '（qaState 0 合格、1 返工、2 报废；仅单人报工 workers 单姓名，多人合并报工未分摊不计，无记录为 null，不编评级）。',
    };
  });

  // 2026-12-15：未来排班计划（确定性规则每日生成，落 records_data kind=schedulePlanDay）
  routes.set('GET page/schedule-plan', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const date = (str(query?.date) ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { date: date || null, available: false, assignments: [], summary: null };
    // 2026-12-15：草案查看——draft=SC-DRAFT-… 时按 date 返回该草案覆盖的那一天「基线 + AI 调整套用后」的完整排期（支持连续多日草案）
    const draftId = (str(query?.draft) ?? '').trim();
    if (draftId) {
      const dr = await pool.query<{ doc: any }>(
        `select doc from records_data where tenant_id = $1::uuid and kind = 'scheduleDraft' and key = $2`,
        [tenantId, draftId],
      );
      if (!dr.rows.length) {
        return { date, available: false, assignments: [], summary: null, draft: { id: draftId, planDates: [] }, note: `未找到草案 ${draftId}。` };
      }
      const draft = dr.rows[0].doc ?? {};
      const byDate: Record<string, any> = {};
      if (draft.mergedPlans && typeof draft.mergedPlans === 'object' && !Array.isArray(draft.mergedPlans)) {
        for (const [d, p] of Object.entries(draft.mergedPlans as Record<string, any>)) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(d) && p && Array.isArray(p.assignments)) byDate[d] = p;
        }
      }
      if (!Object.keys(byDate).length && draft.mergedPlan && Array.isArray(draft.mergedPlan.assignments)) {
        const d = String(draft.mergedPlan.date ?? draft.planDate ?? '');
        if (/^\d{4}-\d{2}-\d{2}$/.test(d)) byDate[d] = draft.mergedPlan;
      }
      const planDates = Object.keys(byDate).sort();
      const changeCount = draft.changeCount ?? (Array.isArray(draft.changes) ? draft.changes.length : 0);
      if (!planDates.length) {
        return {
          date: draft.planDate ?? date, available: false, assignments: [], summary: null,
          draft: { id: draftId, title: draft.title ?? '', planDate: draft.planDate ?? null, planDates: [] },
          note: '该草案只保存了文字建议（旧版草案），没有整合后的排期，无法用 3 个视图查看。',
        };
      }
      const hitDate = byDate[date] ? date : (planDates.includes(draft.planDate) ? draft.planDate : planDates[0]);
      const mp = byDate[hitDate];
      const draftMeta = {
        id: draftId,
        title: draft.title ?? '',
        headline: draft.headline ?? '',
        planDate: hitDate,
        planDates,
        baselineDate: mp.baseline?.date ?? mp.baseDate ?? null,
        baselineRuleVersion: mp.baseline?.ruleVersion ?? null,
        createdAt: draft.createdAt ?? draft.at ?? null,
        model: draft.model ?? '',
        changeCount,
      };
      if (!byDate[date]) {
        // 2026-12-16：草案是一个整体，未覆盖日期不再禁用/报错——直接返回该日基线计划（本草案未调整此日），保持草案上下文
        const base = await pool.query<{ doc: any; version: string; updated_at: string }>(
          `select doc, version::text, updated_at::text from records_data
            where tenant_id = $1::uuid and kind = 'schedulePlanDay' and key = $2`,
          [tenantId, date],
        );
        if (!base.rows.length) {
          return {
            date, available: false, assignments: [], summary: null, draft: draftMeta,
            note: `草案 ${draftId} 未调整 ${date}（草案覆盖 ${planDates.join('、')}）；该日也没有基线排班计划（需先运行 scripts/run-daily-schedule.ts 生成）。`,
          };
        }
        const bdoc = base.rows[0].doc;
        return {
          date,
          available: true,
          version: Number(base.rows[0].version),
          updatedAt: base.rows[0].updated_at,
          ruleVersion: bdoc.ruleVersion,
          baseDate: bdoc.baseDate,
          generatedAt: bdoc.generatedAt,
          summary: bdoc.summary,
          assignments: bdoc.assignments,
          draft: draftMeta,
          note: `草案 ${draftId} 未调整 ${date}（草案只调整了 ${planDates.join('、')}）；当前显示该日基线排班计划。`,
        };
      }
      return {
        date: hitDate,
        available: true,
        planDate: hitDate,
        planDates,
        ruleVersion: mp.ruleVersion,
        baseDate: mp.baseDate,
        generatedAt: mp.generatedAt,
        summary: mp.summary,
        assignments: mp.assignments,
        warnings: mp.warnings ?? [],
        changeCount,
        draft: draftMeta,
        note: `正在查看排程草案 ${draftId}（整合排期日期：${planDates.join('、')}）：基线排班 + AI 调整逐条套用后的完整排期（结构与基线一致）；基线排班本身未被修改。`,
      };
    }
    // 2026-12-16：正式排期——草案发布后按日写 records_data kind=schedulePlanRelease（key=date）。
    // 未来排期优先读正式排期；该日没有发布记录才读基线 schedulePlanDay。（草案查看带 draft 参数的分支在上面，先于此处返回，不受影响）
    const rel = await pool.query<{ doc: any; version: string; updated_at: string }>(
      `select doc, version::text, updated_at::text from records_data
        where tenant_id = $1::uuid and kind = 'schedulePlanRelease' and key = $2`,
      [tenantId, date],
    );
    if (rel.rows.length) {
      const doc = rel.rows[0].doc;
      const rl = doc?.release ?? {};
      return {
        date,
        available: true,
        version: Number(rel.rows[0].version),
        updatedAt: rel.rows[0].updated_at,
        ruleVersion: doc.ruleVersion,
        baseDate: doc.baseDate,
        generatedAt: doc.generatedAt,
        summary: doc.summary,
        assignments: doc.assignments,
        release: {
          draftId: rl.draftId ?? null,
          draftTitle: rl.draftTitle ?? '',
          publishedAt: rl.publishedAt ?? null,
          publishedBy: rl.publishedBy ?? '',
          publishedByCode: rl.publishedByCode ?? '',
          note: rl.note ?? '',
        },
        note: `正式排期：由草案 ${rl.draftId ?? '—'} 发布（${rl.publishedBy || '—'}${rl.publishedByCode ? ` · ${rl.publishedByCode}` : ''} · ${rl.publishedAt || '—'}）；结构与基线一致，基线排班未被修改。`,
      };
    }
    const r = await pool.query<{ doc: any; version: string; updated_at: string }>(
      `select doc, version::text, updated_at::text from records_data
        where tenant_id = $1::uuid and kind = 'schedulePlanDay' and key = $2`,
      [tenantId, date],
    );
    if (!r.rows.length) {
      return { date, available: false, assignments: [], summary: null,
        note: '该日没有排班计划（需先运行 scripts/run-daily-schedule.ts 生成）。' };
    }
    const doc = r.rows[0].doc;
    return {
      date,
      available: true,
      version: Number(r.rows[0].version),
      updatedAt: r.rows[0].updated_at,
      ruleVersion: doc.ruleVersion,
      baseDate: doc.baseDate,
      generatedAt: doc.generatedAt,
      summary: doc.summary,
      assignments: doc.assignments,
      note: '未来排期 = 按固定规则每日生成的排班计划（草稿），不是历史报工；历史报工见「历史报工（参考）」页签。',
    };
  });

  // 2026-12-15：历史回放日期下拉——最近有 labor_entry 的 N 天（默认 7）
  routes.set('GET page/schedule-board/dates', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const n = Math.min(31, Math.max(1, Number(query?.days) || 7));
    const r = await pool.query<{ d: string }>(
      `select distinct starts_at::date::text d from labor_entry
        where tenant_id = $1::uuid order by 1 desc limit $2`,
      [tenantId, n],
    );
    const dates = r.rows.map((x) => x.d);
    return { dates, latest: dates[0] ?? null };
  });

  // 2026-12-15：第 4 个 tab「未报工人员」——车间在册操作工中当天没有 labor_entry 的人，
  // 附 statWorkerDaily 近 90 天报工统计与主要工种（只列事实三档，不写请假）。
  routes.set('GET page/unreported-workers', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const dateArg = (str(query?.date) ?? '').trim();
    const d = await pool.query<{ d: string | null }>(
      `select coalesce($2::date,
                        (select max(starts_at::date) from labor_entry where tenant_id = $1::uuid))::text d`,
      [tenantId, dateArg || null],
    );
    const date = d.rows[0]?.d ?? null;
    if (!date) {
      return { date: null, items: [], summary: { total: 0, recent90: 0, historyOnly: 0, neverReported: 0 },
        note: '没有任何工时记录。' };
    }
    const r = await pool.query<{
      code: string; name: string; dept: string; pos: string; hired_on: string; days: string; mins: string; top: string; last_date: string | null;
      piece_found: boolean; q_ok: string | null; q_bad: string | null; q_rework: string | null; q_scrap: string | null;
    }>(
      `with depts as (
         select id, name from department
          where name in ('制造二科(加工)','制造三科(喷涂)','制造四科(全检)','制造一科(挤压)')
       ), emps as (
         select e.id, e.code, e.name, e.hired_on::text hired_on, d.name dept, lp.name pos
           from employee e
           join depts d on d.id = e.department_id
           join lateral (
             select p.name from employment_assignment ea
               join position p on p.id = ea.position_id
              where ea.employee_id = e.id
              order by ea.effective_from_at desc nulls last
              limit 1
           ) lp on true
          where e.tenant_id = $1::uuid and e.status = 'active' and lp.name = '操作工'
       ), stat as (
         select doc->>'workerCode' wc,
                count(distinct doc->>'date') days,
                sum(coalesce((doc->>'workMinutes')::numeric, 0)) mins
           from records_data
          where tenant_id = $1::uuid and kind = 'statWorkerDaily'
            and doc->>'date' >= to_char(now() - interval '90 days', 'YYYY-MM-DD')
          group by 1
       ), proc as (
         select r.doc->>'workerCode' wc, tp->>'code' code, sum((tp->>'minutes')::numeric) mins
           from records_data r, jsonb_array_elements(r.doc->'processes') tp
          where r.tenant_id = $1::uuid and r.kind = 'statWorkerDaily'
            and r.doc->>'date' >= to_char(now() - interval '90 days', 'YYYY-MM-DD')
          group by 1, 2
       ), top as (
         select wc, string_agg(coalesce(name, code) || ' ' || round(mins / 60, 1) || 'h', '、' order by mins desc) top
           from (select proc.*, o.name, row_number() over (partition by wc order by mins desc) rn
                   from proc left join operation_type o on o.code = proc.code) x
          where rn <= 4 group by wc
       ), last as (
         select employee_id, max(starts_at::date)::text last_date from labor_entry group by 1
       ), piece as (
         select btrim(doc->>'workers') nm,
                sum((doc->>'quantity')::numeric) filter (where doc->>'qaState' = '0')::text ok,
                sum((doc->>'quantity')::numeric) filter (where doc->>'qaState' in ('1','2'))::text bad,
                sum((doc->>'quantity')::numeric) filter (where doc->>'qaState' = '1')::text rework,
                sum((doc->>'quantity')::numeric) filter (where doc->>'qaState' = '2')::text scrap
           from records_data
          where tenant_id = $1::uuid and kind = 'legacy.full.produceFinishDetails'
            and left(doc->>'finishDate', 10) >= to_char(now() - interval '90 days', 'YYYY-MM-DD')
            and doc->>'workers' is not null and doc->>'workers' <> '' and doc->>'workers' not like '%,%'
          group by 1
       )
       select e.code, e.name, e.dept, e.pos, coalesce(e.hired_on, '') hired_on,
              coalesce(s.days, 0)::text days, coalesce(s.mins, 0)::text mins,
              coalesce(t.top, '') top, l.last_date,
              pc.nm is not null as piece_found,
              pc.ok q_ok, pc.bad q_bad, pc.rework q_rework, pc.scrap q_scrap
         from emps e
         left join stat s on s.wc = e.code
         left join top t on t.wc = e.code
         left join last l on l.employee_id = e.id
         left join piece pc on pc.nm = btrim(e.name)
        where not exists (
          select 1 from labor_entry le where le.employee_id = e.id and le.starts_at::date = $2::date
        )
        order by e.dept, coalesce(s.days, 0) desc, e.name`,
      [tenantId, date],
    );
    const items = r.rows.map((x) => {
      const days = Number(x.days);
      const mins = Math.round(Number(x.mins) / 60);
      const avg = days > 0 ? Math.round(Number(x.mins) / days) : 0;
      return {
        employeeCode: x.code, employeeName: x.name, department: x.dept, position: x.pos,
        hiredOn: x.hired_on, days90: days, hours90: mins, avgMinutesPerDay: avg,
        topProcesses: x.top, lastReportDate: x.last_date,
        qualifiedPcs: x.piece_found ? Number(x.q_ok ?? 0) : null,
        badPcs: x.piece_found ? Number(x.q_bad ?? 0) : null,
        reworkPcs: x.piece_found ? Number(x.q_rework ?? 0) : null,
        scrapPcs: x.piece_found ? Number(x.q_scrap ?? 0) : null,
      };
    });
    return {
      date,
      items,
      summary: {
        total: items.length,
        recent90: items.filter((x) => x.days90 > 0).length,
        historyOnly: items.filter((x) => x.days90 === 0 && x.lastReportDate).length,
        neverReported: items.filter((x) => !x.lastReportDate).length,
      },
      note: '口径：employee.status=active 且最新岗位=操作工，部门为四个车间（制造二科·加工/制造三科·喷涂/制造四科·全检/制造一科·挤压），当日无 labor_entry。'
        + '作业统计取 statWorkerDaily 近 90 天（出勤天数/累计工时/日均分钟、主要工种按工序 code 映射 operation_type）+ produceFinishDetails 近 90 天件数（qaState 0 合格/1 返工/2 报废，仅单人报工）；'
        + '「挤压/精切」6 个班组共用制造一科，故按部门列不按班列。无考勤/请假数据：只列是否报工，不推断原因。',
    };
  });

  return routes;
}
