/**
 * schedule-adjust-merge.ts —— AI 排班增量调整：完整基线喂给 AI + 调整项校验套用 + 整合排期
 *
 * 设计口径（2026-12-15 用户定）：
 *   1. 基线必须「全量」给 AI（当日全部班组/师傅/任务，逐条带 #编号）+ 当日订单交期表，
 *      AI 才能基于完整基线做增量调整，而不是只看摘要猜。
 *   2. AI 只输出「结构化建议 + 服从 changes 数组（引用 #编号）」；服务端逐条校验后
 *      确定性套用到基线，生成与 schedulePlanDay 结构完全一致的完整排期 mergedPlan。
 *   3. 采纳 = 把 mergedPlan + AI 建议一起写进独立草案记录（scheduleDraft）；基线不动。
 *   4. 指标/对比甘特/调整清单表全部由服务端按「真实套用结果」计算，不用 AI 自报数字。
 */

export interface PlanAssignment {
  id: string;
  date: string;
  shift: string;
  shiftStart?: string;
  shiftEnd?: string;
  team: string;
  teamCode?: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  orderId?: string;
  orderNo: string;
  dueAt?: string | null;
  priority?: number;
  seqNo?: number;
  opCode?: string;
  opName: string;
  qty: number;
  hours: number;
  start: string;
  end: string;
  rate?: number;
  rateSource?: string;
  skillMinutes?: number;
  borrow?: boolean;
  mustSchedule?: boolean;
}

export interface PlanDoc {
  date: string;
  ruleVersion?: string;
  baseDate?: string | null;
  generatedAt?: string;
  summary: Record<string, unknown>;
  assignments: PlanAssignment[];
}

export interface AppliedChange {
  action: 'move' | 'reassign' | 'defer' | 'add' | 'leave';
  ref: number | null;
  /** 多日草案：该调整所属的排班日期（单日也写） */
  date?: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  note: string;
  /** 按人/按订单整批操作时携带：同批条目的 batch.key 相同，调整清单里合并成一行展示 */
  batch?: { key: string; kind: 'employee' | 'order'; target: string; taskCount: number; hours: number; orders: number; team: string };
}

// ── 时间工具：HH:MM ↔ 分钟（允许 24:00 作为结束时刻）────────────────────
export function parseHm(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (mi < 0 || mi > 59) return null;
  if (h === 24 && mi === 0) return 1440;
  if (h < 0 || h > 23) return null;
  return h * 60 + mi;
}

export function fmtHm(min: number): string {
  if (min >= 1440) return '24:00';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function hmFloat(hm: unknown): number {
  const m = parseHm(hm);
  return m == null ? 0 : Math.round((m / 60) * 100) / 100;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isWarnString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

// ── 1. 完整基线文本（全量任务 + 订单交期，带 #编号）────────────────────
export interface BaselineText {
  text: string;
  refs: PlanAssignment[];
}

export function buildBaselineText(plan: PlanDoc): BaselineText {
  const as = Array.isArray(plan.assignments) ? plan.assignments : [];
  const refs: PlanAssignment[] = [];
  const byTeamShift = new Map<string, Map<string, { name: string; code: string; must: boolean; items: Array<{ ref: number; a: PlanAssignment }> }>>();
  for (const a of as) {
    const k = `${a.team}|${a.shift}`;
    if (!byTeamShift.has(k)) byTeamShift.set(k, new Map());
    const byEmp = byTeamShift.get(k)!;
    const ek = a.employeeId || a.employeeCode || a.employeeName;
    if (!byEmp.has(ek)) byEmp.set(ek, { name: a.employeeName, code: a.employeeCode, must: !!a.mustSchedule, items: [] });
    const rec = byEmp.get(ek)!;
    if (a.mustSchedule) rec.must = true;
    const ref = refs.length;
    refs.push(a);
    rec.items.push({ ref, a });
  }
  const s = plan.summary ?? {};
  const lines: string[] = [];
  lines.push(`【排班基线 ${plan.date}】规则 ${plan.ruleVersion ?? '—'} · 生成于 ${plan.generatedAt ?? '—'} · 基准日 ${plan.baseDate ?? '—'}（数据快照日，次日起排）`);
  lines.push(
    `汇总：在册操作类 ${s.rosterWorkers ?? '—'} 人 · 已排 ${s.workersWorked ?? '—'} 人 · 排班工时 ${Math.round(Number(s.loadHours ?? 0) * 10) / 10}h / 可用 ${s.capacityHours ?? '—'}h · 涉及订单 ${s.ordersTouched ?? '—'} 张 · 计划件数 ${s.qtyPlanned ?? '—'} 件 · 全勤必排 ${s.mustScheduleWorked ?? '—'}/${s.mustScheduleWorkers ?? '—'} 人`,
  );
  const bth = (s.byTeamHours ?? {}) as Record<string, number>;
  lines.push('按班组工时：' + (Object.entries(bth).map(([k, v]) => `${k} ${Math.round(Number(v) * 10) / 10}h`).join('、') || '（无）'));

  const orders = new Map<string, { dueAt: string | null; priority: number }>();
  for (const a of as) {
    if (!orders.has(a.orderNo)) orders.set(a.orderNo, { dueAt: a.dueAt ?? null, priority: Number(a.priority ?? 0) });
  }
  lines.push(`【订单（${orders.size} 张，格式：订单号 交期 优先级）】`);
  for (const [no, o] of orders) lines.push(`${no} ${o.dueAt ?? '无交期'} P${o.priority}`);

  lines.push(`【全部排班任务（${as.length} 条）—— 格式：#编号 时段 工序 订单 数量 时长；调整时用 #编号引用】`);
  for (const [teamShift, byEmp] of byTeamShift) {
    lines.push(`◆ ${teamShift.replace('|', ' / ')}`);
    for (const emp of byEmp.values()) {
      const parts = emp.items.map(({ ref, a }) => `#${ref} ${a.start}-${a.end} ${a.opName} ${a.orderNo} ${a.qty}件 ${Math.round(a.hours * 100) / 100}h`);
      lines.push(`${emp.name}(${emp.code}${emp.must ? '·必排' : ''}): ${parts.join(' | ')}`);
    }
  }
  return { text: lines.join('\n'), refs };
}

// ── 2. 解析 AI 返回的 JSON（容忍 ```json 围栏 / 前后杂字）──────────────
export function parseAiJson(raw: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  const body = s.slice(first, last + 1);
  const tryParse = (t: string): Record<string, unknown> | null => {
    try {
      const obj = JSON.parse(t);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const stripTrailing = (t: string) => t.replace(/,\s*([}\]])/g, '$1');
  const cands: string[] = [body, stripTrailing(body)];
  // AI 偶尔漏写 intent 对象闭合：`],"alternatives":` → `]},"alternatives":`（后面顶层键被包进 intent）
  for (const k of ['alternatives', 'impact', 'changes']) {
    const re = new RegExp(`\\]\\s*,\\s*"${k}"\\s*:`);
    if (re.test(body)) cands.push(stripTrailing(body.replace(re, `]},"${k}":`)));
  }
  for (const t of cands) {
    const obj = tryParse(t);
    if (obj) return obj;
  }
  return null;
}

// ── 3. 校验并套用 changes → 整合排期 mergedPlan ─────────────────────────
interface EmpInfo {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  team: string;
  teamCode: string;
  shift: string;
  mustSchedule: boolean;
}

function snapshot(a: PlanAssignment, ref: number | null): Record<string, unknown> {
  return {
    ref,
    employeeName: a.employeeName,
    team: a.team,
    shift: a.shift,
    start: a.start,
    end: a.end,
    opName: a.opName,
    orderNo: a.orderNo,
    qty: a.qty,
    hours: a.hours,
    mustSchedule: !!a.mustSchedule,
  };
}

export interface MergeResult {
  mergedPlan: Record<string, unknown>;
  applied: AppliedChange[];
  warnings: string[];
}

export function applyAiChanges(plan: PlanDoc, rawChanges: unknown, opts: { eventId?: string } = {}): MergeResult {
  const baseline = Array.isArray(plan.assignments) ? plan.assignments : [];
  const work: PlanAssignment[] = JSON.parse(JSON.stringify(baseline)) as PlanAssignment[];
  const warnings: string[] = [];
  const applied: AppliedChange[] = [];

  const emps = new Map<string, EmpInfo>();
  const shiftCount = new Map<string, Map<string, number>>();
  const orders = new Map<string, { orderId: string; dueAt: string | null; priority: number }>();
  for (const a of baseline) {
    if (!orders.has(a.orderNo)) orders.set(a.orderNo, { orderId: a.orderId ?? '', dueAt: a.dueAt ?? null, priority: Number(a.priority ?? 0) });
    if (!emps.has(a.employeeName)) {
      emps.set(a.employeeName, {
        employeeId: a.employeeId, employeeCode: a.employeeCode, employeeName: a.employeeName,
        team: a.team, teamCode: a.teamCode ?? '', shift: a.shift, mustSchedule: !!a.mustSchedule,
      });
    }
    const cur = emps.get(a.employeeName)!;
    if (a.team && !cur.team) cur.team = a.team;
    if (a.mustSchedule) cur.mustSchedule = true;
    if (!shiftCount.has(a.employeeName)) shiftCount.set(a.employeeName, new Map());
    const sc = shiftCount.get(a.employeeName)!;
    sc.set(a.shift, (sc.get(a.shift) ?? 0) + 1);
  }
  for (const [name, e] of emps) {
    const sc = shiftCount.get(name);
    if (sc && sc.size) e.shift = [...sc.entries()].sort((x, y) => y[1] - x[1])[0][0];
  }

  const shiftWindow = (shift: string): { shiftStart: string; shiftEnd: string } =>
    shift === '中班' ? { shiftStart: '16:00', shiftEnd: '24:00' } : { shiftStart: '08:00', shiftEnd: '16:00' };
  const inferShift = (startMin: number): string => (startMin >= 16 * 60 ? '中班' : '白班');

  const rawList = Array.isArray(rawChanges) ? rawChanges : [];
  // 2026-12-15：不设条数上限——不因条数多截断事实/用户要求（整批动作用 employeeName/orderNo/leave 一条覆盖）
  const touchedRefs = new Set<number>();
  const baselineRefOf = new Map<string, number>();
  baseline.forEach((a, i) => baselineRefOf.set(a.id, i));
  let addedSeq = 0;

  for (let i = 0; i < rawList.length; i++) {
    const c = (rawList[i] ?? {}) as Record<string, unknown>;
    const action = String(c.action ?? '').trim();
    const note = typeof c.note === 'string' ? c.note.trim().slice(0, 120) : '';
    const label = `第 ${i + 1} 条调整`;

    if (action === 'add') {
      const empName = String(c.employeeName ?? '').trim();
      const emp = emps.get(empName);
      if (!emp) { warnings.push(`${label}（add）师傅「${empName}」不在基线人员中，已跳过。`); continue; }
      const sMin = parseHm(c.start);
      const eMin = parseHm(c.end);
      if (sMin == null || eMin == null || eMin <= sMin) { warnings.push(`${label}（add）时段 ${String(c.start ?? '')}-${String(c.end ?? '')} 无效，已跳过。`); continue; }
      const orderNo = String(c.orderNo ?? '').trim();
      const ord = orders.get(orderNo);
      if (!ord) { warnings.push(`${label}（add）订单 ${orderNo || '（空）'} 不在当日基线订单中，已跳过。`); continue; }
      const opName = String(c.opName ?? '').trim();
      if (!opName) { warnings.push(`${label}（add）缺少工序名，已跳过。`); continue; }
      const qty = Number(c.qty);
      if (!Number.isFinite(qty) || qty <= 0) { warnings.push(`${label}（add）数量无效，已跳过。`); continue; }
      const shift = inferShift(sMin);
      const win = shiftWindow(shift);
      const hours = round2((eMin - sMin) / 60);
      const newA: PlanAssignment = {
        id: `${plan.date}|${emp.employeeCode}|ai-${++addedSeq}`,
        date: plan.date, shift, shiftStart: win.shiftStart, shiftEnd: win.shiftEnd,
        team: emp.team, teamCode: emp.teamCode,
        employeeId: emp.employeeId, employeeCode: emp.employeeCode, employeeName: emp.employeeName,
        orderId: ord.orderId, orderNo, dueAt: ord.dueAt, priority: ord.priority, seqNo: 0,
        opCode: '', opName, qty: Math.round(qty), hours,
        start: fmtHm(sMin), end: fmtHm(eMin),
        rate: hours > 0 ? Math.round((qty / hours) * 10) / 10 : 0, rateSource: 'ai_adjust',
        skillMinutes: 0, borrow: false, mustSchedule: emp.mustSchedule,
      };
      work.push(newA);
      applied.push({ action: 'add', ref: null, before: null, after: snapshot(newA, null), note: note || 'AI 补排新增任务' });
      continue;
    }

    const empSel = String(c.employeeName ?? '').trim();
    const orderSel = String(c.orderNo ?? '').trim();
    const hasRef = c.ref !== undefined && c.ref !== null && String(c.ref).trim() !== '';

    // 整批：leave（按人；带 ref 且没给 employeeName 时落到单条）；defer 无 ref 时按人 / 按订单
    if ((action === 'leave' && (empSel || !hasRef)) || (action === 'defer' && !hasRef)) {
      const kind: 'employee' | 'order' = (action === 'leave' || empSel) ? 'employee' : 'order';
      const target = kind === 'employee' ? empSel : orderSel;
      if (!target) {
        warnings.push(`${label}（${action}）缺少 ${action === 'leave' ? 'employeeName' : 'ref / employeeName / orderNo'}，已跳过。`);
        continue;
      }
      if (kind === 'employee' && !emps.has(target)) {
        warnings.push(`${label}（${action}）师傅「${target}」不在基线人员中，已跳过。`);
        continue;
      }
      if (kind === 'order' && !orders.has(target)) {
        warnings.push(`${label}（${action}）订单「${target}」不在当日基线订单中，已跳过。`);
        continue;
      }
      const targets = work.filter((a) => (kind === 'employee' ? a.employeeName === target : a.orderNo === target));
      if (!targets.length) {
        warnings.push(`${label}（${action}）${kind === 'employee' ? `师傅「${target}」` : `订单「${target}」`}当日已无任务，已跳过。`);
        continue;
      }
      const hours = round2(targets.reduce((s, a) => s + Number(a.hours || 0), 0));
      const orderCnt = new Set(targets.map((a) => a.orderNo)).size;
      const batch = {
        key: `${plan.date}|${action}:${kind}:${target}`,
        kind, target,
        taskCount: targets.length, hours, orders: orderCnt,
        team: targets[0]?.team ?? '',
      };
      const actionType = action === 'leave' ? 'leave' : 'defer';
      for (const t of targets) {
        const idx = work.indexOf(t);
        if (idx < 0) continue;
        const ref = baselineRefOf.get(t.id) ?? null;
        const before = snapshot(t, ref);
        work.splice(idx, 1);
        applied.push({
          action: actionType, ref, before, after: null, batch,
          note: note || (actionType === 'leave' ? `缺勤：移出 ${plan.date} 当天全部任务` : `顺延（整批移出 ${plan.date} 排班）`),
        });
      }
      continue;
    }

    const ref = Number(c.ref);
    if (!Number.isInteger(ref) || ref < 0 || ref >= baseline.length) {
      warnings.push(`${label}（${action || '未知动作'}）编号 #${String(c.ref ?? '')} 不在基线任务范围内，已跳过。`);
      continue;
    }
    if (touchedRefs.has(ref)) { warnings.push(`${label} 重复引用 #${ref}，已跳过（同一任务只套用第一次调整）。`); continue; }
    const idx = work.indexOf(work.find((a) => a.id === baseline[ref].id) as PlanAssignment);
    if (idx < 0) { warnings.push(`${label} 引用 #${ref} 已被前面的调整移除，已跳过。`); continue; }
    const cur = work[idx];
    const before = snapshot(cur, ref);

    if (action === 'move') {
      const sMin = parseHm(c.start);
      const eMin = parseHm(c.end);
      if (sMin == null || eMin == null || eMin <= sMin) { warnings.push(`${label}（move #${ref}）时段无效，已跳过。`); continue; }
      touchedRefs.add(ref);
      cur.start = fmtHm(sMin);
      cur.end = fmtHm(eMin);
      cur.hours = round2((eMin - sMin) / 60);
      applied.push({ action: 'move', ref, before, after: snapshot(cur, ref), note: note || '调整时段' });
      continue;
    }

    if (action === 'reassign') {
      const empName = String(c.employeeName ?? '').trim();
      const emp = emps.get(empName);
      if (!emp) { warnings.push(`${label}（reassign #${ref}）师傅「${empName}」不在基线人员中，已跳过。`); continue; }
      // 2026-12-15：默认条件让位于用户要求/事实——不再因「必排人员被排空」跳过，直接套用，汇总里记 overrides
      touchedRefs.add(ref);
      cur.employeeId = emp.employeeId;
      cur.employeeCode = emp.employeeCode;
      cur.employeeName = emp.employeeName;
      cur.team = emp.team;
      cur.teamCode = emp.teamCode;
      cur.mustSchedule = emp.mustSchedule;
      const sMin = parseHm(c.start);
      const eMin = parseHm(c.end);
      if (sMin != null && eMin != null && eMin > sMin) {
        cur.start = fmtHm(sMin);
        cur.end = fmtHm(eMin);
        cur.hours = round2((eMin - sMin) / 60);
        cur.shift = inferShift(sMin);
      } else {
        cur.shift = emp.shift;
      }
      const w = shiftWindow(cur.shift);
      cur.shiftStart = w.shiftStart;
      cur.shiftEnd = w.shiftEnd;
      applied.push({ action: 'reassign', ref, before, after: snapshot(cur, ref), note: note || `改派 ${emp.employeeName}` });
      continue;
    }

    if (action === 'defer' || action === 'leave') {
      // 2026-12-15：同上，不再因「必排人员被排空」跳过
      touchedRefs.add(ref);
      work.splice(idx, 1);
      applied.push({
        action: action === 'leave' ? 'leave' : 'defer', ref, before, after: null,
        note: note || (action === 'leave' ? `缺勤：移出 ${plan.date} 当天排班` : `顺延（移出 ${plan.date} 排班）`),
      });
      continue;
    }

    warnings.push(`${label} 动作「${action || '（空）'}」不支持（只支持 move/reassign/defer/leave/add），已跳过。`);
  }

  // 偏离默认条件的说明（只记录、不拦截）：超过 8 小时、默认必排人员当天被排空等
  const overrides: string[] = [];
  const hoursByEmp = new Map<string, number>();
  for (const a of work) hoursByEmp.set(a.employeeName, (hoursByEmp.get(a.employeeName) ?? 0) + Number(a.hours || 0));
  for (const [name, h] of hoursByEmp) {
    if (h > 8.05) overrides.push(`${name} 调整后当日 ${Math.round(h * 10) / 10} 小时（超过默认 8 小时标准班，按调整保留）。`);
  }

  // 重新计算汇总（与排班基线同结构；必排出勤按调整后真实结果重算）
  const byTeamHours: Record<string, number> = {};
  let loadHours = 0;
  let qtyPlanned = 0;
  const workers = new Set<string>();
  const ordersTouched = new Set<string>();
  let borrowAssignments = 0;
  for (const a of work) {
    loadHours += Number(a.hours || 0);
    qtyPlanned += Number(a.qty || 0);
    byTeamHours[a.team] = (byTeamHours[a.team] ?? 0) + Number(a.hours || 0);
    workers.add(a.employeeId || a.employeeCode || a.employeeName);
    ordersTouched.add(a.orderId || a.orderNo);
    if (a.borrow) borrowAssignments += 1;
  }
  for (const k of Object.keys(byTeamHours)) byTeamHours[k] = round2(byTeamHours[k]);
  const baselineMustNames = new Set(baseline.filter((a) => a.mustSchedule).map((a) => a.employeeName));
  const workedNames = new Set(work.map((a) => a.employeeName));
  const mustMissed = [...baselineMustNames].filter((n) => !workedNames.has(n));
  for (const n of mustMissed) overrides.push(`${n} 为默认必排人员，按本次调整当日无任务（默认条件已按事实/用户要求覆盖）。`);
  const baseSummary = plan.summary ?? {};
  const summary: Record<string, unknown> = {
    ...baseSummary,
    date: plan.date,
    loadHours: round2(loadHours),
    qtyPlanned: Math.round(qtyPlanned),
    assignments: work.length,
    byTeamHours,
    capacityHours: baseSummary.capacityHours ?? null,
    ordersTouched: ordersTouched.size,
    rosterWorkers: baseSummary.rosterWorkers ?? null,
    workersWorked: workers.size,
    borrowAssignments,
    mustScheduleMissed: mustMissed,
    mustScheduleWorked: baselineMustNames.size - mustMissed.length,
    mustScheduleWorkers: baselineMustNames.size || baseSummary.mustScheduleWorkers || 0,
  };

  // 每条调整标注所属日期（多日草案聚合时按日期区分；batch.key 也含日期，见上）
  for (const a of applied) a.date = plan.date;

  const nowIso = new Date().toISOString();
  const mergedPlan: Record<string, unknown> = {
    date: plan.date,
    ruleVersion: plan.ruleVersion ?? 'daily-plan-v1',
    baseDate: plan.baseDate ?? null,
    generatedAt: nowIso,
    source: 'ai-adjust',
    baseline: {
      date: plan.date,
      ruleVersion: plan.ruleVersion ?? null,
      generatedAt: plan.generatedAt ?? null,
      assignments: baseline.length,
    },
    eventId: opts.eventId ?? null,
    adjustedAt: nowIso,
    changeCount: applied.length,
    changes: applied,
    warnings,
    overrides,
    summary,
    assignments: work,
  };

  return { mergedPlan, applied, warnings };
}

// ── 4. 展示结构（对齐视觉稿：intent / metrics / chart / detail / impact / alternatives）──
type Block = { r: string; s: number; e: number; o: string; k: string };

function shortOrder(no: string): string {
  const t = String(no || '');
  return t.length > 4 ? t.slice(-4) : t;
}

function buildChart(baseline: PlanAssignment[], merged: PlanAssignment[], applied: AppliedChange[]): Record<string, unknown> | null {
  if (!applied.length) return null;
  const involved = new Map<string, number>();
  const changedBeforeIds = new Set<string>();
  const changedAfterIds = new Set<string>();

  for (const ch of applied) {
    const bName = ch.before ? String(ch.before.employeeName ?? '') : '';
    const aName = ch.after ? String(ch.after.employeeName ?? '') : '';
    if (bName) involved.set(bName, (involved.get(bName) ?? 0) + 1);
    if (aName) involved.set(aName, (involved.get(aName) ?? 0) + 1);
    if (ch.ref != null && baseline[ch.ref]) changedBeforeIds.add(baseline[ch.ref].id);
  }
  // 调整后新增/改派的任务 id：按前后快照对照 merged 里不在基线中的或改派目标的 id 标 changed
  const baseIds = new Set(baseline.map((a) => a.id));
  const changedRefIds = new Set<string>();
  const deferredBeforeIds = new Set<string>();
  for (const ch of applied) {
    if (ch.ref != null && baseline[ch.ref]) {
      if (ch.action === 'defer') deferredBeforeIds.add(baseline[ch.ref].id);
      else if (ch.action === 'move') changedRefIds.add(baseline[ch.ref].id);
      else if (ch.action === 'reassign') changedRefIds.add(baseline[ch.ref].id);
    }
  }
  for (const a of merged) {
    if (!baseIds.has(a.id)) changedAfterIds.add(a.id);
    if (changedRefIds.has(a.id)) changedAfterIds.add(a.id);
  }
  void deferredBeforeIds;

  const names = [...involved.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 8).map(([n]) => n);
  if (!names.length) return null;
  const resources = names.map((n) => ({ id: n, name: n }));
  const before: Block[] = [];
  const after: Block[] = [];
  for (const a of baseline) {
    if (!names.includes(a.employeeName)) continue;
    before.push({
      r: a.employeeName, s: hmFloat(a.start), e: hmFloat(a.end), o: shortOrder(a.orderNo),
      k: changedBeforeIds.has(a.id) ? 'changed' : 'planned',
    });
  }
  for (const a of merged) {
    if (!names.includes(a.employeeName)) continue;
    after.push({
      r: a.employeeName, s: hmFloat(a.start), e: hmFloat(a.end), o: shortOrder(a.orderNo),
      k: changedAfterIds.has(a.id) ? 'changed' : 'planned',
    });
  }
  return {
    resources,
    before,
    after,
    beforeLabel: '调整前',
    beforeHint: `基线排班（${baseline.length} 条）`,
    afterLabel: '调整后',
    afterHint: 'AI 调整套用后的排期',
    caption: `只画受影响师傅（${names.length} 人）的调整前后对比；红色块为本次改动，其余任务未动。`,
  };
}

function buildDetail(applied: AppliedChange[]): { columns: string[]; rows: string[][] } {
  const columns = ['订单', '工序 · 数量', '师傅 · 班组', '原安排', '调整后', '变化'];
  const rows: string[][] = [];
  const seenBatch = new Set<string>();
  const pick = (x: Record<string, unknown> | null, k: string) => (x && x[k] != null ? String(x[k]) : '—');
  for (const ch of applied) {
    if (rows.length >= 30) break;
    if (ch.batch) {
      if (seenBatch.has(ch.batch.key)) continue;
      seenBatch.add(ch.batch.key);
      const b = ch.before as Record<string, unknown> | null;
      const h = Math.round(ch.batch.hours * 100) / 100;
      const orderCell = ch.batch.kind === 'order' ? ch.batch.target : `${ch.batch.orders} 张单`;
      const whoCell = ch.batch.kind === 'employee' ? `${ch.batch.target} · ${ch.batch.team}` : '订单全部任务';
      const span = b ? `${pick(b, 'start')}–${pick(b, 'end')}` : '—';
      const changeText = `${ch.note}（整批 ${ch.batch.taskCount} 条 / ${h}h）`;
      rows.push([orderCell, `${ch.batch.taskCount} 条任务 · ${h}h`, whoCell, span, '—', changeText]);
      continue;
    }
    const b = ch.before as Record<string, unknown> | null;
    const a = ch.after as Record<string, unknown> | null;
    const orderNo = pick(a ?? b, 'orderNo');
    const opQty = `${pick(a ?? b, 'opName')} · ${pick(a ?? b, 'qty')} 件`;
    const who = `${pick(b ?? a, 'employeeName')}${b && a && b.employeeName !== a.employeeName ? ` → ${String(a.employeeName)}` : ''} · ${pick(a ?? b, 'team')}`;
    const span = (x: Record<string, unknown> | null) => (x ? `${pick(x, 'start')}–${pick(x, 'end')}` : '—');
    const changeText = ch.note || ({ move: '调整时段', reassign: '改派', defer: '顺延（移出当天）', leave: '缺勤（移出当天）', add: 'AI 补排新增' } as Record<string, string>)[ch.action] || ch.action;
    rows.push([orderNo, opQty, who, span(b), span(a), changeText]);
  }
  return { columns, rows };
}

function buildMetrics(baseline: PlanDoc, merged: Record<string, unknown>, applied: AppliedChange[]): Array<{ label: string; value: string; tone?: string }> {
  const sum = (merged.summary ?? {}) as Record<string, unknown>;
  const cap = Number(sum.capacityHours ?? 0);
  const load = Number(sum.loadHours ?? 0);
  const rate = cap > 0 ? `${Math.round((load / cap) * 1000) / 10}%` : '—';
  const removedCount = applied.filter((c) => c.action === 'defer' || c.action === 'leave').length;
  const baseCount = Array.isArray(baseline.assignments) ? baseline.assignments.length : 0;
  const afterCount = Array.isArray(merged.assignments) ? (merged.assignments as unknown[]).length : 0;
  return [
    { label: '负荷率（工时 / 可用）', value: rate, tone: cap > 0 && load > cap ? 'warn' : 'ok' },
    { label: '调整任务', value: `${applied.length} 条`, tone: applied.length ? 'ok' : 'warn' },
    { label: '顺延/缺勤移出', value: `${removedCount} 条`, tone: removedCount ? 'warn' : 'ok' },
    { label: '整合后排班任务', value: `${afterCount} 条（基线 ${baseCount}）`, tone: 'ok' },
  ];
}

function strList(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isWarnString).map((x) => x.trim().slice(0, 160)).slice(0, max);
}

export interface StructuredResult {
  headline: string;
  aiHeadline?: string;
  intent: { label: string; why: string[]; gain: string[]; cost: string[] } | null;
  alternatives: Array<{ name: string; tag: string; points: string[]; cost: string; best: string; recommended: boolean }> | null;
  metrics: Array<{ label: string; value: string; tone?: string }>;
  chart: Record<string, unknown> | null;
  detail: { columns: string[]; rows: string[][] };
  impact: string;
  based: string;
  owner: string;
  warnings: string[];
  unchangedNote: string;
}

export function buildStructuredResult(
  ai: Record<string, unknown>,
  baseline: PlanDoc,
  merged: Record<string, unknown>,
  applied: AppliedChange[],
  warnings: string[],
): StructuredResult {
  const aiHeadline = typeof ai.headline === 'string' ? ai.headline.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 160) : '';

  let intent: StructuredResult['intent'] = null;
  const it = ai.intent as Record<string, unknown> | undefined;
  if (it && typeof it === 'object') {
    const label = typeof it.label === 'string' ? it.label.trim().slice(0, 60) : '';
    const why = strList(it.why, 4);
    const gain = strList(it.gain, 4);
    const cost = strList(it.cost, 4);
    if (label || why.length || gain.length || cost.length) intent = { label: label || '增量调整', why, gain, cost };
  }

  let alternatives: StructuredResult['alternatives'] = null;
  if (Array.isArray(ai.alternatives)) {
    const list = ai.alternatives
      .map((x) => {
        const o = (x ?? {}) as Record<string, unknown>;
        const name = typeof o.name === 'string' ? o.name.trim().slice(0, 40) : '';
        if (!name) return null;
        return {
          name,
          tag: typeof o.tag === 'string' ? o.tag.trim().slice(0, 12) : '',
          points: strList(o.points, 3),
          cost: typeof o.cost === 'string' ? o.cost.trim().slice(0, 80) : '',
          best: typeof o.best === 'string' ? o.best.trim().slice(0, 80) : '',
          recommended: !!o.recommended,
        };
      })
      .filter((x): x is NonNullable<typeof x> => !!x)
      .slice(0, 3);
    if (list.length) alternatives = list;
  }

  const baseCount = Array.isArray(baseline.assignments) ? baseline.assignments.length : 0;
  const afterCount = Array.isArray(merged.assignments) ? (merged.assignments as unknown[]).length : 0;
  const countAct = (a: AppliedChange['action']) => applied.filter((c) => c.action === a).length;
  const actParts: string[] = [];
  if (countAct('defer')) actParts.push(`顺延移出 ${countAct('defer')} 条`);
  if (countAct('leave')) actParts.push(`缺勤移出 ${countAct('leave')} 条`);
  if (countAct('move')) actParts.push(`改时段 ${countAct('move')} 条`);
  if (countAct('reassign')) actParts.push(`换人 ${countAct('reassign')} 条`);
  if (countAct('add')) actParts.push(`新增补排 ${countAct('add')} 条`);
  // 2026-12-15：headline / impact 一律用服务端「真实套用结果」拼，不用 AI 自报数字（AI 会把被校验拦截的条数也算进去）。
  const rawLabel = ai.intent && typeof (ai.intent as Record<string, unknown>).label === 'string' ? String((ai.intent as Record<string, unknown>).label).trim().slice(0, 60) : '';
  const labelPrefix = rawLabel ? `${rawLabel}：` : '';
  const headline = applied.length
    ? `${labelPrefix}套用调整 ${applied.length} 条（${actParts.join('、') || '无变化'}），整合后排班 ${afterCount} 条（基线 ${baseCount} 条）${warnings.length ? `；${warnings.length} 条建议被校验拦截` : ''}。`
    : `${labelPrefix}未套用任何调整（基线 ${baseCount} 条不变）${warnings.length ? `；${warnings.length} 条建议被校验拦截` : ''}。`;
  const impact = `共套用 ${applied.length} 条调整${actParts.length ? `（${actParts.join('、')}）` : ''}；其余基线任务保持原安排不变${warnings.length ? `；${warnings.length} 条 AI 建议因校验规则未落地（见校验提示）` : ''}。`;
  const unchangedNote = `其余 ${Math.max(0, afterCount - applied.filter((c) => c.action === 'move' || c.action === 'reassign' || c.action === 'add').length)} 条任务保持基线原安排不变。`;
  const s = (baseline.summary ?? {}) as Record<string, unknown>;
  const based = `依据：排班基线 ${baseline.date}（${baseline.ruleVersion ?? '—'}，${baseCount} 条任务 / ${s.workersWorked ?? '—'} 人）+ 用户调整要求；AI 建议逐条校验后确定性套用到基线（${baseline.assignments.length} 条 → ${afterCount} 条）。`;
  const owner = '计划员采纳 → 生产主管评审 → 班组长确认派工';

  return {
    headline,
    aiHeadline,
    intent,
    alternatives,
    metrics: buildMetrics(baseline, merged, applied),
    chart: buildChart(baseline.assignments ?? [], (merged.assignments as PlanAssignment[]) ?? [], applied),
    detail: buildDetail(applied),
    impact,
    based,
    owner,
    warnings,
    unchangedNote,
  };
}

// ── 5. 多日草案展示结构（按天调用 AI 的各日结果聚合；chart 单日才有意义 → 多日置空，detail 加「日期」列）──
export interface DayMergeResult {
  plan: PlanDoc;
  merged: Record<string, unknown>;
  applied: AppliedChange[];
  warnings: string[];
}

export function buildStructuredResultMulti(
  aiPrimary: Record<string, unknown>,
  days: DayMergeResult[],
  allApplied: AppliedChange[],
  allWarnings: string[],
): StructuredResult {
  const first = days[0];
  const base = buildStructuredResult(aiPrimary, first.plan, first.merged, first.applied, allWarnings);
  if (days.length <= 1) return base;
  const dates = days.map((x) => x.plan.date);
  const baseCount = days.reduce((s, x) => s + (Array.isArray(x.plan.assignments) ? x.plan.assignments.length : 0), 0);
  const afterCount = days.reduce((s, x) => s + (Array.isArray(x.merged.assignments) ? (x.merged.assignments as unknown[]).length : 0), 0);
  const countAct = (a: AppliedChange['action']) => allApplied.filter((c) => c.action === a).length;
  const actParts: string[] = [];
  if (countAct('defer')) actParts.push(`顺延移出 ${countAct('defer')} 条`);
  if (countAct('leave')) actParts.push(`缺勤移出 ${countAct('leave')} 条`);
  if (countAct('move')) actParts.push(`改时段 ${countAct('move')} 条`);
  if (countAct('reassign')) actParts.push(`换人 ${countAct('reassign')} 条`);
  if (countAct('add')) actParts.push(`新增补排 ${countAct('add')} 条`);
  const rawLabel = aiPrimary.intent && typeof (aiPrimary.intent as Record<string, unknown>).label === 'string'
    ? String((aiPrimary.intent as Record<string, unknown>).label).trim().slice(0, 60) : '';
  const labelPrefix = rawLabel ? `${rawLabel}：` : '';
  const blocked = allWarnings.length ? `；${allWarnings.length} 条建议被校验拦截` : '';
  const headline = allApplied.length
    ? `${labelPrefix}按 ${dates.length} 天（${dates[0].slice(5)}~${dates[dates.length - 1].slice(5)}）套用调整 ${allApplied.length} 条（${actParts.join('、') || '无变化'}），整合后排班 ${afterCount} 条（基线 ${baseCount} 条）${blocked}。`
    : `${labelPrefix}未套用任何调整（基线 ${baseCount} 条不变）${blocked}。`;

  let load = 0;
  let cap = 0;
  for (const x of days) {
    const s = (x.merged.summary ?? {}) as Record<string, unknown>;
    load += Number(s.loadHours ?? 0);
    cap += Number(s.capacityHours ?? 0);
  }
  const rate = cap > 0 ? `${Math.round((load / cap) * 1000) / 10}%` : '—';
  const removed = countAct('defer') + countAct('leave');
  const perDay = days.map((x) => `${x.plan.date.slice(5)} ${(x.merged.assignments as unknown[]).length}/${x.plan.assignments.length}`).join(' · ');
  const metrics = [
    { label: '负荷率（工时 / 可用）', value: rate, tone: cap > 0 && load > cap ? 'warn' : 'ok' },
    { label: '调整任务', value: `${allApplied.length} 条（${dates.length} 天）`, tone: allApplied.length ? 'ok' : 'warn' },
    { label: '顺延/缺勤移出', value: `${removed} 条`, tone: removed ? 'warn' : 'ok' },
    { label: '整合后排班任务', value: `${afterCount} 条（基线 ${baseCount}）`, tone: 'ok' },
  ];
  const columns = ['日期', ...base.detail.columns];
  const rows: string[][] = [];
  for (const x of days) {
    const d = buildDetail(x.applied);
    for (const r of d.rows) {
      if (rows.length >= 30) break;
      rows.push([x.plan.date, ...r]);
    }
    if (rows.length >= 30) break;
  }
  const impact = `共套用 ${allApplied.length} 条调整${actParts.length ? `（${actParts.join('、')}）` : ''}，覆盖 ${dates.length} 天（${dates.join('、')}）；其余基线任务保持原安排不变${allWarnings.length ? `；${allWarnings.length} 条 AI 建议因校验规则未落地（见校验提示）` : ''}。`;
  const based = `依据：排班基线 ${dates.join('、')}（共 ${baseCount} 条任务）+ 用户调整要求；AI 建议逐条校验后确定性套用到各日基线（整合后 ${afterCount} 条：${perDay}）。`;
  return {
    ...base,
    headline,
    metrics,
    chart: null,
    detail: { columns, rows },
    impact,
    based,
    warnings: allWarnings,
    unchangedNote: '其余任务保持各日基线原安排不变。',
  };
}
