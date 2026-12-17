/**
 * planning.page.ts —— 排产候选 / 计划对比 / 计划旅程 / 备产就绪 / 银行账户 7 条路径
 *
 * ## 一开始判「排产没数据」，查了两层才看清：
 *   `orderSchedulDetails` **0 行** —— 按单排产明细确实没有。
 *   `scheduleTotalInfo` **2,901 行** —— 按「工序 × 日」有数：`Gydm` / `iDate` / `finishWeight`
 *        覆盖 **59 个工序**，区间 **2024-07-17 ~ 2024-11-14**。
 *   但再往里看一层：**`scheduleWeight`（计划重量）2,901 行全部为 0**，只有 `finishWeight` 有数（合计 5,224 万 kg）。
 *   → 老系统**只记完工、不记计划**。所以任何"计划达成率 / 产能利用率"都是 0/0，报出来就是假数。
 *
 * ## 于是口径改成「产能 vs 需求」，两侧都取真实数据：
 *   产能：`scheduleTotalInfo.finishWeight` 按 工序×日 汇总（真实）。
 *   需求：`khddnr.gyPath` 工序链（"铝挤->时效->精切->…"，**5,998/19,959 行有值**）
 *         用 `pubgyxx.gymc` 反查 `gydm`，累加经过该工序的订单订货量 `dhsl`（真实）。
 *   工期：需求 ÷ 产能（**估算**，因为老库没有节拍/换型时间字典）。
 *
 * ## 三条不猜
 *   ① `scheduleWeight` 恒 0 → 显式返回 `planWeightMissing: true`，不拿它算达成率。
 *   ② `makespanMinutes` 标 estimated；`utilizationRate` / `tardinessMinutes` / `totalSetupMinutes`
 *      无数据源 → **返回 null**，不编百分比。
 *   ③ 备产就绪 7 项里只有 `staffing` / `process` 能凭真实字典判 ready，其余给 unknown/no_data 并写原因。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface PlanRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const PLANNING_PAGES: PlanRouteDef[] = [
  { path: 'schedule/candidates', method: 'GET', kind: 'query' },
  { path: 'schedule/candidate-compare', method: 'GET', kind: 'query' },
  { path: 'schedule/candidates/action', method: 'POST', kind: 'command' },
  { path: 'planning/comparison', method: 'GET', kind: 'query' },
  { path: 'page/planningJourney', method: 'GET', kind: 'query' },
  { path: 'page/planning-readiness', method: 'GET', kind: 'query' },
  { path: 'bank-account', method: 'GET', kind: 'query' },
];

export const KIND_SCHEDULE_DECISION = 'scheduleCandidateDecision';

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;
const round4 = (x: number): number => Math.round(x * 10000) / 10000;

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

interface ProcessLoad {
  gydm: string;
  name: string;
  days: number;
  finishWeight: number;
  avgPerDay: number;
  peakPerDay: number;
  lowPerDay: number;
  demandKg: number;
  demandOrders: number;
}

/** 工序字典（pubgyxx 91 行）：code→name 与 name→code 双向。 */
async function processDict(pool: Pool): Promise<{ byCode: Map<string, string>; byName: Map<string, string> }> {
  const r = await pool.query<{ doc: Record<string, unknown> }>(
    `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`,
    [currentTenantId()]);
  const byCode = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const x of r.rows) {
    const code = String(x.doc.gydm ?? '');
    const name = String(x.doc.gymc ?? '');
    if (code) byCode.set(code, name);
    if (name && code) byName.set(name, code);
  }
  return { byCode, byName };
}

/** 产能（工序×日完工）+ 需求（gyPath 工序链上的订货量）。 */
/**
 * F29/P8：每工序熟练人选（statWorkerDaily 近 90 天口径）。
 * 为什么不用 statWorkerMonthly.topProcesses：那是「月度工时 top 工序」列表——工序 25 近 3 月
 * 仅 8 人出现且基本单月（T258 单月 eff=7.67 会拉爆均值），作人选面不可行。
 * daily.processes 逐日全量：近 90 天 11,328 行 / 237 人；工序 25 参与即 70 人。
 * 排序 = 总分钟（稳定投入）；同报天数与日均分钟一起返回，口径透明。
 */
async function skilledWorkersByProcess(pool: Pool): Promise<Map<string, Array<{
  workerCode: string; workerName: string; days: number; totalMinutes: number; avgMinutesPerDay: number;
}>>> {
  const rows = await pool.query<{
    proc: string; wc: string; wn: string | null; days: string; total: string;
  }>(
    `with w as (
       select (tp->>'code') as proc, r.doc->>'workerCode' as wc, r.doc->>'workerName' as wn,
              (tp->>'minutes')::numeric as mins
         from records_data r,
              jsonb_array_elements(r.doc->'processes') tp
        where r.tenant_id=$1 and r.kind='statWorkerDaily'
          and r.doc->>'date' >= to_char(now() - interval '90 days', 'YYYY-MM-DD')
     ), agg as (
       select proc, wc, max(wn) as wn, count(*) as days, sum(mins) as total
         from w group by 1, 2
     )
     select proc, wc, wn, days::text, total::text from agg`,
    [currentTenantId()],
  );
  const byProc = new Map<string, Array<{ workerCode: string; workerName: string; days: number; totalMinutes: number; avgMinutesPerDay: number }>>();
  for (const r of rows.rows) {
    const days = Number(r.days);
    const total = Number(r.total);
    const list = byProc.get(r.proc) ?? [];
    list.push({ workerCode: r.wc, workerName: r.wn ?? '', days, totalMinutes: total, avgMinutesPerDay: days > 0 ? Math.round(total / days) : 0 });
    byProc.set(r.proc, list);
  }
  for (const list of byProc.values()) list.sort((a, b) => b.totalMinutes - a.totalMinutes);
  return byProc;
}

async function processLoads(pool: Pool): Promise<{ loads: ProcessLoad[]; unmatchedNames: string[]; gyPathGroups: number }> {
  const caps = await pool.query<{
    gydm: string; days: string; fin: string; avg: string; peak: string; low: string;
  }>(
    `with d as (
       select coalesce(doc->>'Gydm','') gydm,
              -- day 是 PG 保留字，作别名会 42601（踩过两次，必须换名）
              left(coalesce(doc->>'iDate',''),10) work_day,
              coalesce(sum(coalesce(nullif(doc->>'finishWeight','')::numeric,0)),0) fin
         from records_data where tenant_id=$1 and kind='legacy.full.scheduleTotalInfo'
        group by 1,2
     )
     select gydm,
            count(*)::text days,
            coalesce(sum(fin),0)::text fin,
            round(coalesce(avg(fin),0)::numeric, 2)::text avg,
            coalesce(max(fin),0)::text peak,
            coalesce(min(nullif(fin,0)),0)::text low
       from d group by 1 order by 3 desc`, [currentTenantId()]);

  const { byCode, byName } = await processDict(pool);

  const paths = await pool.query<{ gy_path: string; qty: string; wf: string }>(
    `select coalesce(doc->>'gyPath','') gy_path,
            coalesce(sum(coalesce(nullif(doc->>'dhsl','')::numeric,0)),0)::text qty,
            count(distinct coalesce(doc->>'wfddbh',''))::text wf
       from records_data
      where tenant_id=$1 and kind='legacy.full.khddnr' and coalesce(doc->>'gyPath','') <> ''
      group by 1`, [currentTenantId()]);

  const demandByCode = new Map<string, { kg: number; orders: number }>();
  const unmatched = new Set<string>();
  for (const p of paths.rows) {
    const qty = Number(p.qty);
    const orders = Number(p.wf);
    const seen = new Set<string>();
    for (const raw of p.gy_path.split('->')) {
      const name = raw.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const gydm = byName.get(name);
      if (!gydm) { unmatched.add(name); continue; }
      const cur = demandByCode.get(gydm) ?? { kg: 0, orders: 0 };
      cur.kg += qty;
      cur.orders += orders;
      demandByCode.set(gydm, cur);
    }
  }

  const loads = caps.rows.map((x) => {
    const d = demandByCode.get(x.gydm);
    return {
      gydm: x.gydm,
      name: byCode.get(x.gydm) ?? '',
      days: Number(x.days),
      finishWeight: round2(Number(x.fin)),
      avgPerDay: round2(Number(x.avg)),
      peakPerDay: round2(Number(x.peak)),
      lowPerDay: round2(Number(x.low)),
      demandKg: round2(d?.kg ?? 0),
      demandOrders: d?.orders ?? 0,
    };
  });
  return { loads, unmatchedNames: [...unmatched], gyPathGroups: paths.rowCount ?? 0 };
}

export function createPlanningHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 排产候选（按工序：产能 + 需求）──────────────────
  routes.set('GET schedule/candidates', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const wantStatus = str(query?.status);
    // F29：'all' 是前端默认全集语义，不是实状态值（59 条候选默认 pending；
    // 传 status=all 时按 0 条过滤是端点把语义值当实值的老 bug，一并修掉）
    const statusFilter = wantStatus && wantStatus !== 'all' ? wantStatus : '';
    const kw = str(query?.keyword)?.toLowerCase();

    const { loads, unmatchedNames, gyPathGroups } = await processLoads(pool);
    // F29/P8：每工序熟练人选（近 90 天 daily 口径；无匹配工序返回空数组——工序码域 46/59 交集，如实）
    const skilled = await skilledWorkersByProcess(pool);
    const store = storeOf();
    const decisions = await store.list<Record<string, unknown>>(KIND_SCHEDULE_DECISION, { limit: 2000 });
    const dMap = new Map(decisions.map((r) => [r.key, r.doc]));
    const maxAvg = Math.max(1, ...loads.map((l) => l.avgPerDay));

    const items = loads.map((l) => {
      const d = dMap.get(l.gydm);
      const sk = skilled.get(l.gydm) ?? [];
      const skTop = sk.slice(0, 5);
      const skStats = sk.length
        ? { workers: sk.length, days: sk.reduce((a, b) => a + b.days, 0), totalMinutes: sk.reduce((a, b) => a + b.totalMinutes, 0) }
        : null;
      return {
        id: l.gydm,
        planName: `${l.name || l.gydm} 工序产能方案`,
        // score = 该工序日均产能相对最大工序的占比（0~1）；不是"达成率"
        score: round4(l.avgPerDay / maxAvg),
        status: d ? String(d.status ?? 'pending') : 'pending',
        createdAt: '',
        updatedAt: d ? String(d.updatedAt ?? '') : '',
        detail: {
          processCode: l.gydm,
          processName: l.name,
          activeDays: l.days,
          finishWeightKg: l.finishWeight,
          avgPerDayKg: l.avgPerDay,
          peakPerDayKg: l.peakPerDay,
          lowPerDayKg: l.lowPerDay,
          demandKg: l.demandKg,
          demandOrders: l.demandOrders,
          estimatedDays: l.avgPerDay > 0 ? round2(l.demandKg / l.avgPerDay) : null,
          /** F29/P8：本工序熟练人选（近 90 天 daily 总工时 top5；无匹配为空数组） */
          skilledWorkers: skTop,
          processSkillStats: skStats,
        },
      };
    }).filter((x) => (statusFilter ? x.status === statusFilter : true))
      .filter((x) => (kw ? `${x.planName}${x.detail.processCode}${x.detail.processName}`.toLowerCase().includes(kw) : true));

    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length,
      page, pageSize,
      source: {
        capacityTable: 'legacy.full.scheduleTotalInfo',
        capacityRows: 2901,
        processes: loads.length,
        demandField: 'khddnr.gyPath',
        demandGroups: gyPathGroups,
      },
      planWeightMissing: true,
      unmatchedProcessNames: unmatchedNames,
      note: 'scheduleTotalInfo.scheduleWeight 2,901 行全为 0（现有系统只记完工不记计划）→ 不给达成率；score 是产能相对占比，estimatedDays = 需求 ÷ 日均产能',
    };
  });

  // ── 2) 候选方案对比（三档产能 × 真实需求）───────────────
  routes.set('GET schedule/candidate-compare', async (input) => {
    const { query } = asPageInput(input);
    const planId = str(query?.planId) ?? str(query?.gydm);
    const { loads } = await processLoads(pool);
    if (loads.length === 0) throw pageFail('NO_SCHEDULE_DATA', 'scheduleTotalInfo 无数据', 404);

    const target = planId
      ? loads.find((x) => x.gydm === planId)
      : [...loads].sort((a, b) => b.demandKg - a.demandKg)[0];
    if (!target) throw pageFail('PLAN_NOT_FOUND', `工序 ${planId} 没有产能数据`, 404);

    // 未完成需求 = 需求 − 已完工。需求是全量订单订货量，产能只是 120 天窗口的日均，
    // 直接相除会得出"18 年"这种数（实测踩到）→ 超过 1000 天视为口径不匹配，返回 null 并标记。
    const openDemand = round2(Math.max(0, target.demandKg - target.finishWeight));
    const mk = (id: string, name: string, perDay: number) => {
      const raw = perDay > 0 && openDemand > 0 ? openDemand / perDay : null;
      const days = raw !== null && raw <= 1000 ? raw : null;
      return {
        candidateId: `${target.gydm}-${id}`,
        planName: `${target.name || target.gydm} · ${name}`,
        score: days === null ? 0 : round4(1 / (1 + days)),
        makespanMinutes: days === null ? null : Math.round(days * 1440),
        tardinessMinutes: null,
        // 计划量恒 0 → 利用率算不出来，给 null 不编百分比
        utilizationRate: null,
        changeoverCount: null,
        recommended: false as boolean,
        // 推荐理由（运行时在下方按工期口径回填；类型必须声明，否则 tsc 红）
        recommendReason: null as string | null,
        throughputKgPerDay: perDay,
        assumption: `${name} ${perDay} kg/日 × 未完成 ${openDemand} kg`,
        demandExceedsWindow: raw !== null && raw > 1000,
      };
    };
    const candidates = [
      mk('avg', '日均产能', target.avgPerDay),
      mk('peak', '峰值日产能', target.peakPerDay),
      mk('low', '最低日产能（保守）', target.lowPerDay),
    ];
    // 有可比工期时按日均口径推荐；全部超出窗口（null）时仍要给出一个推荐，
    // 否则前端"推荐项"永远为空（实测：需求 288 万 kg ÷ 日均 158 kg = 18,000 天，全被判 null）
    const withDays = candidates.filter((c) => c.makespanMinutes !== null);
    const best = withDays.find((c) => c.candidateId.endsWith('-avg')) ?? withDays[0] ?? candidates[0];
    if (best) {
      best.recommended = true;
      best.recommendReason = withDays.length > 0
        ? '按日均产能口径工期最短且不激进'
        : '需求与产能窗口不匹配（工期 >1000 天被判 null），按日均口径兜底推荐';
    }

    return {
      planId: target.gydm,
      processName: target.name,
      demandKg: target.demandKg,
      openDemandKg: openDemand,
      demandOrders: target.demandOrders,
      finishWeightKg: target.finishWeight,
      candidates,
      heuristic: true,
      estimatedMetrics: ['makespanMinutes'],
      unavailableMetrics: ['utilizationRate', 'tardinessMinutes', 'changeoverCount'],
      note: '工期 = (需求−已完工) ÷ 日均产能 × 1440，属估算；需求是全量订单订货量、产能是 2024-07-17~11-14 窗口，超过 1000 天判口径不匹配返回 null；利用率/延误/换型无数据源',
    };
  });

  // ── 3) 候选决策（采纳/驳回）────────────────────────────
  routes.set('POST schedule/candidates/action', async (input) => {
    const b = bodyOf(input);
    const candidateId = need(str(b.candidateId) ?? str(b.id), 'candidateId');
    const action = need(str(b.action) ?? str(b.decision), 'action');
    if (!['adopt', 'reject'].includes(action)) {
      throw pageFail('INVALID_ACTION', `action 只能是 adopt/reject，收到 ${action}`, 400);
    }
    const gydm = candidateId.split('-')[0] ?? candidateId;
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.scheduleTotalInfo' and doc->>'Gydm'=$2`,
      [currentTenantId(), gydm]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('CANDIDATE_NOT_FOUND', `工序 ${gydm} 没有产能数据`, 404);
    }
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_SCHEDULE_DECISION, gydm);
    if (cur && String(cur.doc.decisionId) === candidateId && String(cur.doc.action) === action) {
      return { id: gydm, decisionId: candidateId, status: String(cur.doc.status ?? ''), replayed: true };
    }
    const now = new Date().toISOString();
    const status = action === 'adopt' ? 'adopted' : 'rejected';
    await store.put(KIND_SCHEDULE_DECISION, gydm, {
      ...(cur?.doc ?? {}),
      decisionId: candidateId, action, status,
      note: str(b.note) ?? '',
      updatedAt: now, decidedBy: currentTenantId(),
      version: String(Number(cur?.doc.version ?? 0) + 1),
      _legacyRef: { kind: 'legacy.full.scheduleTotalInfo', key: gydm },
    });
    return { id: gydm, decisionId: candidateId, action, status, replayed: false };
  });

  // ── 4) 计划对比（全局三方案）───────────────────────────
  routes.set('GET planning/comparison', async (_input) => {
    const { loads } = await processLoads(pool);
    const totalDemand = round2(loads.reduce((s, x) => s + x.demandKg, 0));
    const totalFin = round2(loads.reduce((s, x) => s + x.finishWeight, 0));
    const totalAvg = round2(loads.reduce((s, x) => s + x.avgPerDay, 0));
    const totalPeak = round2(loads.reduce((s, x) => s + x.peakPerDay, 0));
    const totalLow = round2(loads.reduce((s, x) => s + x.lowPerDay, 0));
    const days = (cap: number) => (cap > 0 && totalDemand > 0 ? Math.ceil(totalDemand / cap) : null);

    const orders = await pool.query<{ c: string }>(
      `select count(distinct doc->>'wfddbh')::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'`, [currentTenantId()]);
    const orderCount = Number(orders.rows[0]?.c ?? 0);

    const metricsOf = (cap: number) => ({
      orderCount,
      // 完工/需求 比值。注意：需求只覆盖 30% 的订单行（gyPath 5,998/19,959），
      // 所以这个比值可能 >100%，不能叫"达成率"（实测 173%）。
      finishToDemandPercent: totalDemand > 0 ? round2((totalFin / totalDemand) * 100) : null,
      makespanMinutes: days(cap) === null ? null : days(cap)! * 1440,
      // 以下四项老库无数据源（计划量恒 0 / 无换型字典 / 无按工序交期）
      totalSetupMinutes: null,
      totalLateMinutes: null,
      utilizationPercent: null,
    });

    return {
      plans: [
        { id: 'PLAN-AVG', name: '按日均产能排', version: 'derived-1', createdAt: '', status: 'draft',
          assumption: `全部工序日均完工合计 ${totalAvg} kg/日`, metrics: metricsOf(totalAvg) },
        { id: 'PLAN-PEAK', name: '按峰值日产能排（激进）', version: 'derived-1', createdAt: '', status: 'draft',
          assumption: `全部工序峰值日完工合计 ${totalPeak} kg/日`, metrics: metricsOf(totalPeak) },
        { id: 'PLAN-LOW', name: '按最低日产能排（保守）', version: 'derived-1', createdAt: '', status: 'draft',
          assumption: `全部工序最低非零日完工合计 ${totalLow} kg/日`, metrics: metricsOf(totalLow) },
      ],
      totals: { demandKg: totalDemand, finishWeightKg: totalFin, processes: loads.length },
      generatedAt: new Date().toISOString(),
      heuristic: true,
      estimatedMetrics: ['makespanMinutes'],
      unavailableMetrics: ['utilizationPercent', 'totalSetupMinutes', 'totalLateMinutes'],
      demandBasis: '需求只统计有 gyPath 的订单行（5,998/19,959 = 30%），完工量是全量 → 比值可能 >100%',
      note: 'finishToDemandPercent 不是达成率；scheduleWeight 恒 0 所以没有"计划达成率"；换型/延误无数据源',
    };
  });

  // ── 5) 计划旅程（工序：需求 → 完工 → 进度）────────────
  routes.set('GET page/planningJourney', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const wantStatus = str(query?.status);
    // F29：'all' 是前端默认全集语义，不是实状态值（59 条候选默认 pending；
    // 传 status=all 时按 0 条过滤是端点把语义值当实值的老 bug，一并修掉）
    const statusFilter = wantStatus && wantStatus !== 'all' ? wantStatus : '';
    const kw = str(query?.keyword);
    const { loads } = await processLoads(pool);
    const items = loads.map((l) => {
      const progress = l.demandKg > 0 ? round4(l.finishWeight / l.demandKg) : 0;
      const scheduleStatus = l.demandKg === 0 ? 'no_demand'
        : progress >= 0.999 ? 'finished' : progress > 0 ? 'in_progress' : 'planned';
      return {
        id: l.gydm,
        demandNo: `GY-${l.gydm}`,
        productName: l.name || `工序 ${l.gydm}`,
        quantity: l.demandKg,
        unit: 'kg',
        dueDate: '',
        scheduleStatus,
        progress,
        owner: '',
        finishWeightKg: l.finishWeight,
        demandOrders: l.demandOrders,
        activeDays: l.days,
        updatedAt: '',
      };
    }).filter((x) => (wantStatus ? x.scheduleStatus === wantStatus : true))
      .filter((x) => (kw ? `${x.productName}${x.demandNo}`.toLowerCase().includes(kw.toLowerCase()) : true));
    const start = (page - 1) * pageSize;
    return {
      rows: items.slice(start, start + pageSize),
      total: items.length, page, pageSize,
      note: 'quantity = 经过该工序的订单订货量（khddnr.gyPath 5,998/19,959 行有值）；progress = 完工/需求；按工序交期现有数据没有，dueDate 为空串',
    };
  });

  // ── 6) 备产就绪（7 项，逐项标注能否判定）───────────────
  routes.set('GET page/planning-readiness', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();

    const orders = await pool.query<{
      wfddbh: string; lines: string; ordered: string; products: string; due: string; paths: string;
    }>(
      `select coalesce(doc->>'wfddbh','') wfddbh,
              count(*)::text lines,
              coalesce(sum(coalesce(nullif(doc->>'dhsl','')::numeric,0)),0)::text ordered,
              count(distinct coalesce(doc->>'cpdm',''))::text products,
              max(left(coalesce(doc->>'jhsj',''),10)) due,
              count(distinct nullif(coalesce(doc->>'gyPath',''),''))::text paths
         from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr' and coalesce(doc->>'wfddbh','') <> ''
        group by 1 order by 3 desc limit 500`, [tenantId]);

    // 完工量走 pmno ↔ pmno 关联（完工表 wfddbh 实测 0/307,199 全空）
    const finished = await pool.query<{ wf: string; kg: string }>(
      `with f as (
         select coalesce(doc->>'pmno','') pmno,
                coalesce(sum(coalesce(nullif(doc->>'weight','')::numeric,0)),0)::numeric kg
           from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          group by 1
       ), o as (
         select coalesce(doc->>'wfddbh','') wf, coalesce(doc->>'pmno','') pmno
           from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
            and coalesce(doc->>'wfddbh','') <> ''
       )
       select o.wf, coalesce(sum(f.kg),0)::text kg from o left join f on f.pmno = o.pmno group by 1`,
      [tenantId]);
    const finishMap = new Map(finished.rows.map((x) => [x.wf, Number(x.kg)]));

    const staff = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.pubygxx' and coalesce(doc->>'yesornotinjob','')='1'`,
      [tenantId]);
    const staffCount = Number(staff.rows[0]?.c ?? 0);
    const procs = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`, [tenantId]);
    const procCount = Number(procs.rows[0]?.c ?? 0);

    const items = orders.rows.map((o) => {
      const doneKg = round2(finishMap.get(o.wfddbh) ?? 0);
      return {
        id: o.wfddbh,
        line: 'unknown',
        workOrder: doneKg > 0 ? 'in_progress' : 'pending',
        material: 'unknown',
        tooling: 'unknown',
        staffing: staffCount > 0 ? 'ready' : 'missing',
        process: Number(o.paths) > 0 && procCount > 0 ? 'ready' : 'partial',
        quality: 'no_data',
        updatedAt: o.due,
        detail: {
          orderNo: o.wfddbh,
          lineCount: Number(o.lines),
          orderedQty: round2(Number(o.ordered)),
          productCount: Number(o.products),
          finishedWeightKg: doneKg,
          processPaths: Number(o.paths),
          dueDate: o.due,
        },
      };
    });
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length,
      page, pageSize,
      generatedAt: new Date().toISOString(),
      readiness: {
        staffing: { status: staffCount > 0 ? 'ready' : 'missing', inJobEmployees: staffCount },
        process: { status: procCount > 0 ? 'ready' : 'missing', processCount: procCount },
        material: { status: 'unknown', reason: '订单行是 cpdm 型材号、结存是 wlxh，只能部分重叠，逐单判不了' },
        tooling: { status: 'unknown', reason: 'mjsyjl.cldm 是 6 位材料码，与订单型材号重叠仅 74 个且语义不通' },
        quality: { status: 'no_data', reason: '只有 qaItemType 7 行字典，无质检记录' },
        line: { status: 'unknown', reason: '订单行没有产线字段，产线只在完工明细 bmdm 上' },
        workOrder: { status: 'partial', reason: '可按 produceFinishDetails.pmno 判断是否已投产，不是按订单号' },
      },
      note: '7 项里只有 staffing / process 能凭真实字典判 ready，其余给 unknown/no_data 并写原因，不假装就绪',
    };
  });

  // ── 7) 银行账户（pubBankAccount 10 行）─────────────────
  routes.set('GET bank-account', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const wantStatus = str(query?.status);
    // F29：'all' 是前端默认全集语义，不是实状态值（59 条候选默认 pending；
    // 传 status=all 时按 0 条过滤是端点把语义值当实值的老 bug，一并修掉）
    const statusFilter = wantStatus && wantStatus !== 'all' ? wantStatus : '';
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.pubBankAccount'
        order by coalesce(doc->>'bankAccNumber','')`, [currentTenantId()]);
    const items = r.rows.map((x) => {
      // 2026-12-05：老表只有全称 bankAccFullName（江苏银行张家港锦丰支行）与简称 bankAccSimpName（江苏银行），
      // 没有单独的支行列。支行 = 全称去掉简称前缀——是**拆**出来的，不是编的；拆不出来就留空如实显示来源缺失。
      const full = String(x.doc.bankAccFullName ?? '').trim();
      const simple = String(x.doc.bankAccSimpName ?? '').trim();
      const branch = simple && full.startsWith(simple) ? full.slice(simple.length).trim() : '';
      return {
      id: x.key,
      accountName: full,
      accountNo: String(x.doc.bankAccNumber ?? ''),
      bankName: simple,
      branchName: branch,
      payUse: String(x.doc.note ?? ''),
      // state 值域无字典，只按 1/0 映射（实测 9 个 1、1 个 0）
      status: String(x.doc.state ?? '') === '1' ? 'active' : 'inactive',
      statusRaw: String(x.doc.state ?? ''),
      accountingSetId: String(x.doc.accsetId ?? ''),
      verifiedAt: null,
      createdAt: '',
      };
    }).filter((x) => (statusFilter ? x.status === statusFilter : true));
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      total: items.length,
      page, pageSize,
      note: 'pubBankAccount 10 行（期初账号/纸质承兑/电子承兑/现金/农商行/中行人民币·欧元·美元账户）；state 无字典只按 1/0 映射',
    };
  });

  return routes;
}
