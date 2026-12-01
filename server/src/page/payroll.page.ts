/**
 * payroll.page.ts —— 人事薪资（9 个前端已声明方法）
 *
 * 覆盖：
 *   PayrollCorrectionApi.listMyDrafts                     page/payrollCorrection/drafts
 *   PayrollSettlementApi.list / publish / settle           page/payrollSettlement
 *   PayrollCalculationApi.listAdjustments / calculate      page/payrollCalculation
 *   PayslipAppealApi.listPayslips / listAppeals / submitAppeal  page/payslipAppeal
 *
 * 真实数据（实测）：
 *   pubygxx 1,026 人：ygdm 员工代码 / ygxm 姓名 / bmdm 部门 / zw 职位 / baseWages 基本工资（样本 7,569.35）
 *                     / gzsj 入职日 / yesornotinjob（0=572 离职、1=454 在职）
 *   salaryData 0 行、salaryCatalog 0 行 —— **老系统没有工资台账**（只有人事档案里的"基本工资"）
 *
 * 所以本模块的钱只有一处有真实来源：`baseWages`。社保、个税、绩效、考勤扣款在老库**没有数据源**，
 * 一律不在服务端"估算"：`calculate` 只按传入的 allowances/deductions 计算，未传就记 0 并显式标注
 * `_noLegacyTaxSource: true`。这样财务看到的是"基数真实 + 增减项由人填"，而不是编出来的工资。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface PayrollRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const PAYROLL_PAGES: PayrollRouteDef[] = [
  { path: 'page/payrollCorrection/drafts', method: 'GET', kind: 'query' },
  { path: 'page/payrollSettlement', method: 'GET', kind: 'query' },
  { path: 'page/payrollSettlement/{}/publish', method: 'POST', kind: 'command' },
  { path: 'page/payrollSettlement/{}/settle', method: 'POST', kind: 'command' },
  { path: 'page/payrollCalculation/adjustments', method: 'GET', kind: 'query' },
  { path: 'page/payrollCalculation/calculate', method: 'POST', kind: 'command' },
  { path: 'page/payslipAppeal/payslips', method: 'GET', kind: 'query' },
  { path: 'page/payslipAppeal/appeals', method: 'GET', kind: 'query' },
  { path: 'page/payslipAppeal/appeal', method: 'POST', kind: 'command' },
];

export const KIND_PAYROLL_RUN = 'payrollRun';
export const KIND_PAYROLL_ADJUST = 'payrollAdjustment';
export const KIND_PAYSLIP_APPEAL = 'payslipAppeal';

interface Employee {
  _key: string;
  ygdm?: string;
  ygxm?: string;
  bmdm?: string;
  zw?: string;
  baseWages?: string | number;
  gzsj?: string;
  yesornotinjob?: string | number;
}

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createPayrollHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 工资计算调整单（草稿）────────────────────────────────
  routes.set('GET page/payrollCalculation/adjustments', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_PAYROLL_ADJUST];
    for (const [f, v] of [['employeeCode', str(query?.employeeCode)], ['status', str(query?.status)], ['period', str(query?.period)]] as const) {
      if (v === undefined) continue;
      args.push(v);
      where.push(`doc->>'${f}' = $${args.length}`);
    }
    const whereSql = where.join(' and ');
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, args);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${whereSql} order by updated_at desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    return {
      items: rows.rows.map((r) => ({ id: r.key, ...r.doc })),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
    };
  });

  // ── 2) 工资计算：基数真实，增减项由人给 ──────────────────────
  routes.set('POST page/payrollCalculation/calculate', async (input) => {
    const b = bodyOf(input);
    const period = need(str(b.period), 'period');
    if (!/^\d{4}-\d{2}$/.test(period)) throw pageFail('INVALID_PERIOD', `period 需为 YYYY-MM：${period}`, 400);
    const deptCode = str(b.departmentCode);
    const includeLeft = str(b.includeLeft) === '1';

    const emps = await readLegacyPage<Employee>(pool, {
      table: 'pubygxx',
      filters: [{ field: 'bmdm', value: deptCode }],
      allowedFields: ['bmdm', 'ygdm', 'yesornotinjob'] as const,
      page: 1,
      pageSize: 2000,
      orderBy: { field: 'ygdm' },
    });
    const list = emps.items.filter((e) => (includeLeft ? true : String(e.yesornotinjob ?? '1') === '1'));
    if (list.length === 0) throw pageFail('NO_EMPLOYEE', '该范围内没有在职员工', 404);

    // 增减项：调用方按时给（不内置税率表 —— 老库没有税务配置数据）
    const allowanceOf = typeof b.allowancePerPerson === 'number' ? b.allowancePerPerson : 0;
    const deductionOf = typeof b.deductionPerPerson === 'number' ? b.deductionPerPerson : 0;
    const adjustments = Array.isArray(b.adjustments) ? (b.adjustments as Record<string, unknown>[]) : [];
    const adjByEmp = new Map<string, number>();
    for (const a of adjustments) {
      const code = str(a.employeeCode);
      if (!code) continue;
      adjByEmp.set(code, (adjByEmp.get(code) ?? 0) + n(a.amount));
    }

    const lines = list.map((e) => {
      const base = round2(n(e.baseWages));
      const adj = round2(adjByEmp.get(String(e.ygdm ?? '')) ?? 0);
      const gross = round2(base + allowanceOf + adj);
      const net = round2(gross - deductionOf);
      return {
        employeeCode: String(e.ygdm ?? e._key),
        employeeName: String(e.ygxm ?? ''),
        departmentCode: String(e.bmdm ?? ''),
        position: String(e.zw ?? ''),
        baseWages: base,
        allowance: round2(allowanceOf),
        adjustment: adj,
        deduction: round2(deductionOf),
        grossPay: gross,
        netPay: net,
      };
    });
    const totalGross = round2(lines.reduce((s, l) => s + l.grossPay, 0));
    const totalNet = round2(lines.reduce((s, l) => s + l.netPay, 0));

    const store = storeOf();
    // 调整单落库：listAdjustments 读的就是这张表；同一(员工,期间)后来者覆盖，保留最新口径
    for (const a of adjustments) {
      const code = str(a.employeeCode);
      const amt = n(a.amount);
      if (!code || amt === 0) continue;
      await store.put(KIND_PAYROLL_ADJUST, `${code}:${period}`, {
        employeeCode: code, period, amount: round2(amt),
        reason: str(a.reason) ?? '', status: 'draft',
        createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
      });
    }
    const runId = str(b.runId) ?? `PR-${period}-${deptCode ?? 'ALL'}`;
    if (await store.has(KIND_PAYROLL_RUN, runId)) {
      throw pageFail('ALREADY_EXISTS', `工资单 ${runId} 已存在（同一期间同一范围只能算一次）`, 409);
    }
    const doc = {
      runId, period, departmentCode: deptCode ?? null,
      employeeCount: lines.length, lines,
      totalGross, totalNet,
      status: 'calculated',
      calculatedAt: new Date().toISOString(), calculatedBy: currentTenantId(),
      version: '1',
      _noLegacyTaxSource: true,
      _source: 'legacy.full.pubygxx(baseWages)',
    };
    await store.insert(KIND_PAYROLL_RUN, runId, doc);
    return { ...doc, id: runId };
  });

  // ── 3) 工资结算：列表 / 发布 / 结算 ─────────────────────────
  routes.set('GET page/payrollSettlement', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_PAYROLL_RUN];
    for (const [f, v] of [['status', str(query?.status)], ['period', str(query?.period)]] as const) {
      if (v === undefined) continue;
      args.push(v);
      where.push(`doc->>'${f}' = $${args.length}`);
    }
    const whereSql = where.join(' and ');
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, args);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${whereSql} order by doc->>'period' desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    return {
      items: rows.rows.map((r) => {
        const d = r.doc as { lines?: unknown[] };
        return {
          id: r.key,
          runId: r.key,
          period: r.doc.period, departmentCode: r.doc.departmentCode ?? null,
          employeeCount: r.doc.employeeCount, totalGross: r.doc.totalGross, totalNet: r.doc.totalNet,
          status: r.doc.status, calculatedAt: r.doc.calculatedAt,
          lineCount: Array.isArray(d.lines) ? d.lines.length : 0,
        };
      }),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
    };
  });

  const transitionRun = (action: 'publish' | 'settle') => async (input: unknown) => {
    const runId = need(paramsOf(input)['0'], 'runId');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_PAYROLL_RUN, runId);
    if (!cur) throw pageFail('NOT_FOUND', `工资单 ${runId} 不存在`, 404);
    const from = String(cur.doc.status ?? '');
    const expect = action === 'publish' ? 'calculated' : 'published';
    const to = action === 'publish' ? 'published' : 'settled';
    if (from === to) return { runId, status: to, replayed: true };
    if (from !== expect) {
      throw pageFail('INVALID_TRANSITION', `工资单 ${runId} 当前 ${from}，不能 ${action}（要求 ${expect}）`, 409);
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_PAYROLL_RUN, runId, String(cur.doc.version ?? 1), (d) => ({
      ...d,
      status: to, version: next,
      [`${action}edAt`]: new Date().toISOString(),
      [`${action}edBy`]: currentTenantId(),
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { runId, status: to, version: Number(next) };
  };
  routes.set('POST page/payrollSettlement/{}/publish', transitionRun('publish'));
  routes.set('POST page/payrollSettlement/{}/settle', transitionRun('settle'));

  // ── 4) 工资条（从工资单展开，人仍是真实员工）────────────────
  routes.set('GET page/payslipAppeal/payslips', async (input) => {
    const { query } = asPageInput(input);
    const period = str(query?.period);
    const employeeCode = str(query?.employeeCode);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const store = storeOf();
    const runs = await store.list<{ lines?: Array<Record<string, unknown>>; period?: string; runId?: string }>(KIND_PAYROLL_RUN, { limit: 200 });
    const all: Array<Record<string, unknown>> = [];
    for (const r of runs) {
      if (period && String(r.doc.period ?? '') !== period) continue;
      for (const l of r.doc.lines ?? []) {
        if (employeeCode && String(l.employeeCode ?? '') !== employeeCode) continue;
        all.push({ id: `${String(r.doc.runId ?? r.key)}:${String(l.employeeCode)}`, runId: r.doc.runId ?? r.key, period: r.doc.period, ...l });
      }
    }
    const start = (page - 1) * pageSize;
    return { items: all.slice(start, start + pageSize), total: all.length, page, pageSize };
  });

  routes.set('GET page/payslipAppeal/appeals', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_PAYSLIP_APPEAL];
    for (const [f, v] of [['status', str(query?.status)], ['employeeCode', str(query?.employeeCode)]] as const) {
      if (v === undefined) continue;
      args.push(v);
      where.push(`doc->>'${f}' = $${args.length}`);
    }
    const whereSql = where.join(' and ');
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, args);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${whereSql} order by updated_at desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    return { items: rows.rows.map((r) => ({ id: r.key, ...r.doc })), total: Number(total.rows[0]?.c ?? 0), page, pageSize };
  });

  routes.set('POST page/payslipAppeal/appeal', async (input) => {
    const b = bodyOf(input);
    const employeeCode = need(str(b.employeeCode), 'employeeCode');
    const period = need(str(b.period), 'period');
    const reason = need(str(b.reason), 'reason');
    // 员工必须真实存在于人事档案
    const emp = await pool.query<{ doc: Employee }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubygxx' and doc->>'ygdm'=$2 limit 1`,
      [currentTenantId(), employeeCode]);
    if (!emp.rowCount) throw pageFail('EMPLOYEE_NOT_FOUND', `员工 ${employeeCode} 不在人事档案`, 404);
    const store = storeOf();
    const appealId = `${employeeCode}:${period}`;
    if (await store.has(KIND_PAYSLIP_APPEAL, appealId)) {
      throw pageFail('ALREADY_EXISTS', `该员工 ${period} 的工资申诉已存在`, 409);
    }
    const doc = {
      appealId, employeeCode,
      employeeName: String(emp.rows[0].doc.ygxm ?? ''),
      period, reason,
      amountDisputed: round2(n(b.amountDisputed)),
      expectedAmount: round2(n(b.expectedAmount)),
      status: 'open',
      submittedAt: new Date().toISOString(), submittedBy: currentTenantId(),
      version: '1',
      _legacyRef: { kind: 'legacy.full.pubygxx', key: employeeCode },
    };
    await store.insert(KIND_PAYSLIP_APPEAL, appealId, doc);
    return { ...doc, id: appealId };
  });

  // ── 5) 更正草稿（工资调整单）────────────────────────────────
  routes.set('GET page/payrollCorrection/drafts', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2', "doc->>'status'='draft'"];
    const args: unknown[] = [tenantId, KIND_PAYROLL_ADJUST];
    const mine = str(query?.employeeCode);
    if (mine) { args.push(mine); where.push(`doc->>'employeeCode'=$${args.length}`); }
    const whereSql = where.join(' and ');
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, args);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${whereSql} order by updated_at desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    return { items: rows.rows.map((r) => ({ id: r.key, ...r.doc })), total: Number(total.rows[0]?.c ?? 0), page, pageSize };
  });

  return routes;
}
