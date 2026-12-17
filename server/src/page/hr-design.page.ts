/**
 * hr-design.page.ts —— 人事 / 设计 / 销售辅助 三个族共 24 条路径
 *
 * 覆盖：
 *   page/peopleJourney、page/peopleQualifications、page/employeeQualification、
 *   page/personnelHistory、page/people-task-route、people、payroll-checks、payroll/variance、
 *   labor-entry/list、labor-entry/create
 *   page/designOverview、page/design-states、page/designVersions、page/engineeringJourney、
 *   page/productSpecification、page/processRouteDraft、page/wiki-drafts(+/{})
 *   page/importPreview、page/customerService/overview、page/deliveryReturn/page(+followUp)、
 *   page/priceRiskPlan(+plan)、page/futuresBook/list(+create)、page/salesRiskOverview、
 *   page/salesTaskRoute(+list)、page/quote/detail、page/taskSearch
 *
 * ## 真实数据（实测）
 *   pubygxx 1,026 人：ygdm / ygxm / bmdm / zw 职位 / xl 学历（910 null、68 初中、15 大专…）/ baseWages
 *                     / gzsj 入职 / contractEndDate 合同到期 / yesornotinjob（1=在职 454）
 *   employeeTrans 279 行：ygdm / oldBmdm / transBmdm / transDate（部门异动，不是岗位异动）
 *   produceWorkers 459,860 行：flowVouId 报工单 / workerCx / workHour 工时 / startTime / endTime
 *   wlmz 905 行：wlxh / wlmc / mjdm / produceWidth / perBoxCount / iState
 *   wlPmNo 1,430 行：pmNO / wlxh / cutFlag / bestTccd / fixLength
 *   xsfhdml 7,359 行：xsfhdh / fhrq / khdm / **thbs（0=6,549 正常 / 1=810 退货）**
 *   sailprice 74 行：bjdh / wldm / totalFee / priceType
 *
 * ## 三条诚实标注
 *   ① `xl`（学历）910/1,026 为空 → 资格列表里 `level` 为空的比例要在返回里说
 *   ② 老库没有"岗位序列/职级"表，资格用 `zw`（职位）+ `xl`（学历）拼，不编职级
 *   ③ 退货单靠 `xsfhdml.thbs=1` 识别（810 行），没有独立退货单表
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { materialInfoMap } from './material-names.js';
import { createJsonStore } from '../db/json-store.js';

export interface HrDesignRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const HR_DESIGN_PAGES: HrDesignRouteDef[] = [
  { path: 'page/peopleJourney', method: 'GET', kind: 'query' },
  { path: 'page/peopleQualifications', method: 'GET', kind: 'query' },
  { path: 'page/employeeQualification', method: 'GET', kind: 'query' },
  { path: 'page/personnelHistory', method: 'GET', kind: 'query' },
  { path: 'page/people-task-route', method: 'GET', kind: 'query' },
  { path: 'people', method: 'GET', kind: 'query' },
  { path: 'payroll-checks', method: 'GET', kind: 'query' },
  { path: 'payroll/variance', method: 'GET', kind: 'query' },
  { path: 'labor-entry/list', method: 'GET', kind: 'query' },
  { path: 'labor-entry/create', method: 'POST', kind: 'command' },
  { path: 'page/designOverview', method: 'GET', kind: 'query' },
  { path: 'page/design-states', method: 'GET', kind: 'query' },
  { path: 'page/designVersions', method: 'GET', kind: 'query' },
  { path: 'page/engineeringJourney', method: 'GET', kind: 'query' },
  { path: 'page/productSpecification', method: 'GET', kind: 'query' },
  { path: 'page/processRouteDraft', method: 'GET', kind: 'query' },
  { path: 'page/wiki-drafts', method: 'GET', kind: 'query' },
  { path: 'page/wiki-drafts/{}', method: 'GET', kind: 'query' },
  { path: 'page/importPreview', method: 'GET', kind: 'query' },
  { path: 'page/customerService/overview', method: 'GET', kind: 'query' },
  { path: 'page/deliveryReturn/page', method: 'GET', kind: 'query' },
  { path: 'page/deliveryReturn/followUp', method: 'POST', kind: 'command' },
  { path: 'page/priceRiskPlan', method: 'GET', kind: 'query' },
  { path: 'page/priceRiskPlan/plan', method: 'GET', kind: 'query' },
  { path: 'page/futuresBook/list', method: 'GET', kind: 'query' },
  { path: 'page/futuresBook/create', method: 'POST', kind: 'command' },
  { path: 'page/salesRiskOverview', method: 'GET', kind: 'query' },
  { path: 'page/salesTaskRoute', method: 'GET', kind: 'query' },
  { path: 'page/salesTaskRoute/list', method: 'GET', kind: 'query' },
  { path: 'page/quote/detail', method: 'GET', kind: 'query' },
  { path: 'page/taskSearch', method: 'GET', kind: 'query' },
];

export const KIND_LABOR_ENTRY = 'laborEntry';
export const KIND_FUTURES_BOOK = 'futuresBook';
export const KIND_RETURN_FOLLOWUP = 'deliveryReturnFollowUp';

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createHrDesignHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  const deptMap = async (): Promise<Map<string, string>> => {
    const r = await pool.query<{ doc: { bmdm?: string; bmmc?: string } }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubbmxx'`, [currentTenantId()]);
    return new Map(r.rows.map((x) => [String(x.doc.bmdm ?? ''), String(x.doc.bmmc ?? '')]));
  };

  // ── 人事：员工旅程（工资分档 + 合同到期）────────────────────
  routes.set('GET page/peopleJourney', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const today = new Date().toISOString().slice(0, 10);
    const in90 = addDays(today, 90);
    // 部门名里带「离职」的算已离职（老库没有独立的在职标志，页面同口径）
    const depts = await deptMap();
    const leftCodes = [...depts.entries()].filter(([, name]) => /离职/.test(String(name))).map(([code]) => code);

    // 状态筛选下推到 SQL：'在职' / '待续签' / '已离职'。这是「区间 + 否定」条件，
    // 等值过滤表达不了，所以用常量片段（片段内 $1 起编，见 legacy-query rawWhere）。
    const wantStatus = str(query?.status);
    const CE = `coalesce(doc->>'contractEndDate','')`;
    let rawWhere: { sql: string; values: readonly unknown[] } | undefined;
    if (wantStatus === '待续签') {
      rawWhere = { sql: `${CE} >= $1 and ${CE} <= $2`, values: [today, in90] };
    } else if (wantStatus === '已离职') {
      rawWhere = { sql: `doc->>'bmdm' = any($1::text[])`, values: [leftCodes] };
    } else if (wantStatus === '在职') {
      rawWhere = {
        sql: `not (doc->>'bmdm' = any($1::text[])) and not (${CE} >= $2 and ${CE} <= $3)`,
        values: [leftCodes, today, in90],
      };
    }

    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubygxx',
      filters: [{ field: 'bmdm', value: str(query?.departmentCode) }],
      allowedFields: ['bmdm', 'ygdm', 'zw'] as const,
      keyword: { fields: ['ygdm', 'ygxm', 'zw'], value: str(query?.keyword) },
      orderBy: { field: 'ygdm' },
      page, pageSize,
      rawWhere,
    });
    // 工资档按真实 baseWages 分位切（不是编的档位）
    const band = await pool.query<{ p25: string; p50: string; p75: string }>(
      `select percentile_cont(0.25) within group (order by coalesce(nullif(doc->>'baseWages','')::numeric,0))::text p25,
              percentile_cont(0.5)  within group (order by coalesce(nullif(doc->>'baseWages','')::numeric,0))::text p50,
              percentile_cont(0.75) within group (order by coalesce(nullif(doc->>'baseWages','')::numeric,0))::text p75
         from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'`, [tenantId]);
    const p25 = Number(band.rows[0]?.p25 ?? 0);
    const p50 = Number(band.rows[0]?.p50 ?? 0);
    const p75 = Number(band.rows[0]?.p75 ?? 0);
    // 全量口径：页面「员工档案 N 人 / 合同待续签 N 人 / 在职 N 人」必须是全库数
    const EXP2 = `coalesce(doc->>'contractEndDate','') >= $2 and coalesce(doc->>'contractEndDate','') <= $3`;
    const LEFT2 = `doc->>'bmdm' = any($4::text[])`;
    const statR = await pool.query<{ total: string; expiring: string; left: string; injob: string; bands: string; zero_pay: string; ce_filled: string }>(
      `select count(*)::text total,
              count(*) filter (where ${EXP2})::text expiring,
              count(*) filter (where ${LEFT2})::text left,
              count(*) filter (where not (${LEFT2}) and not (${EXP2}))::text injob,
              count(distinct (case
                 when coalesce(nullif(doc->>'baseWages','')::numeric,0) >= $5 then 'B4'
                 when coalesce(nullif(doc->>'baseWages','')::numeric,0) >= $6 then 'B3'
                 when coalesce(nullif(doc->>'baseWages','')::numeric,0) >= $7 then 'B2' else 'B1' end))::text bands,
              count(*) filter (where coalesce(nullif(doc->>'baseWages','')::numeric,0) = 0)::text zero_pay,
              count(*) filter (where coalesce(doc->>'contractEndDate','') <> '')::text ce_filled
         from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'`,
      [tenantId, today, in90, leftCodes, p75, p50, p25],
    );
    const st = statR.rows[0];
    const items = r.items.map((e) => {
      const sal = n(e.baseWages);
      const contractEnd = String(e.contractEndDate ?? '').slice(0, 10);
      return {
        id: String(e.ygdm ?? e._key ?? ''),
        employeeName: String(e.ygxm ?? ''),
        department: depts.get(String(e.bmdm ?? '')) ?? String(e.bmdm ?? ''),
        role: String(e.zw ?? ''),
        salaryBand: sal >= p75 ? 'B4' : sal >= p50 ? 'B3' : sal >= p25 ? 'B2' : 'B1',
        currentSalary: round2(sal),
        hireDate: String(e.gzsj ?? '').slice(0, 10),
        contractEndDate: contractEnd || null,
        contractExpiring: Boolean(contractEnd && contractEnd >= today && contractEnd <= in90),
        nextReviewDate: contractEnd || null,
        inJob: String(e.yesornotinjob ?? '1') === '1',
      };
    });
    return {
      items, total: r.total, page, pageSize,
      stats: {
        total: Number(st?.total ?? 0),
        expiring: Number(st?.expiring ?? 0),
        left: Number(st?.left ?? 0),
        inJob: Number(st?.injob ?? 0),
        bands: Number(st?.bands ?? 0),
        // 数据完整度：薪资 0 值人数 / 合同到期日已填人数（页面要说明，不能只显示 0）
        zeroPay: Number(st?.zero_pay ?? 0),
        contractFilled: Number(st?.ce_filled ?? 0),
      },
      bands: { p25: round2(p25), p50: round2(p50), p75: round2(p75) },
      note: 'salaryBand 按真实 baseWages 的 P25/P50/P75 切分，不是固定档位表',
    };
  });

  // ── 人事：资格（职位 + 学历）──────────────────────────────
  const qualifications = async (input: unknown) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubygxx',
      keyword: { fields: ['ygdm', 'ygxm', 'zw', 'xl'], value: str(query?.keyword) },
      orderBy: { field: 'ygdm' },
      page, pageSize,
    });
    const depts = await deptMap();
    const missing = r.items.filter((x) => str(x.xl) === undefined).length;
    return {
      items: r.items.map((e) => ({
        id: String(e.ygdm ?? e._key ?? ''),
        employeeId: String(e.ygdm ?? ''),
        personId: String(e.ygdm ?? ''),
        employeeName: String(e.ygxm ?? ''),
        personName: String(e.ygxm ?? ''),
        department: depts.get(String(e.bmdm ?? '')) ?? '',
        position: String(e.zw ?? ''),
        qualificationName: String(e.xl ?? ''),
        qualificationLevel: String(e.xl ?? ''),
        profession: String(e.profession ?? ''),
        identified: str(e.xl) !== undefined,
      })),
      total: r.total, page, pageSize,
      missingQualification: missing,
      note: '现有数据没有资格证表；本页用 zw（职位）+ xl（学历）表达，xl 为空的在 identified=false 中标出',
    };
  };
  routes.set('GET page/peopleQualifications', qualifications);
  routes.set('GET page/employeeQualification', qualifications);

  // ── 人事：异动历史（employeeTrans 279）────────────────────
  routes.set('GET page/personnelHistory', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'employeeTrans',
      filters: [{ field: 'ygdm', value: str(query?.employeeId) }],
      allowedFields: ['ygdm', 'oldBmdm', 'transBmdm'] as const,
      keyword: { fields: ['ygdm'], value: str(query?.keyword) },
      orderBy: { field: 'transDate', dir: 'desc' },
      page, pageSize,
    });
    const depts = await deptMap();
    const emps = await pool.query<{ doc: { ygdm?: string; ygxm?: string } }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'`, [currentTenantId()]);
    const nameMap = new Map(emps.rows.map((x) => [String(x.doc.ygdm ?? ''), String(x.doc.ygxm ?? '')]));
    return {
      items: r.items.map((x) => ({
        id: String(x._key ?? ''),
        employeeId: String(x.ygdm ?? ''),
        employeeName: nameMap.get(String(x.ygdm ?? '')) ?? '',
        positionCode: '',
        positionName: '',
        departmentName: depts.get(String(x.transBmdm ?? '')) ?? String(x.transBmdm ?? ''),
        qualificationCode: '',
        fromDepartment: depts.get(String(x.oldBmdm ?? '')) ?? String(x.oldBmdm ?? ''),
        toDepartment: depts.get(String(x.transBmdm ?? '')) ?? String(x.transBmdm ?? ''),
        transDate: String(x.transDate ?? ''),
        note: String(x.note ?? ''),
      })),
      total: r.total, page, pageSize,
      note: 'employeeTrans 是**部门异动**（oldBmdm→transBmdm），现有数据没有岗位异动记录',
    };
  });

  // ── 人事：任务路由（合同到期 / 无学历登记）──────────────────
  routes.set('GET page/people-task-route', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const today = new Date().toISOString().slice(0, 10);
    const soon = addDays(today, 90);
    const expiring = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'
          and coalesce(doc->>'contractEndDate','') <> ''
          and left(doc->>'contractEndDate',10) between $2 and $3
        order by left(doc->>'contractEndDate',10) limit $4`,
      [tenantId, today, soon, pageSize]);
    const noQual = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'
          and coalesce(doc->>'xl','') = ''`, [tenantId]);
    const steps = [
      ...expiring.rows.map((x) => ({
        id: `CONTRACT-${String(x.doc.ygdm ?? '')}`,
        title: `${String(x.doc.ygxm ?? '')} 合同 ${String(x.doc.contractEndDate ?? '').slice(0, 10)} 到期`,
        status: 'DUE', owner: 'HR',
        updatedAt: String(x.doc.contractEndDate ?? ''),
      })),
      { id: 'QUAL-MISSING', title: `学历未登记 ${noQual.rows[0]?.c ?? 0} 人`, status: 'TODO', owner: 'HR', updatedAt: '' },
    ];
    const start = (page - 1) * pageSize;
    return {
      routeId: 'people-default',
      personName: '', personId: '',
      steps: steps.slice(start, start + pageSize),
      total: steps.length, page, pageSize,
      note: '任务由真实字段派生：合同 90 天内到期 + 学历未登记人数',
    };
  });

  // ── 员工列表（people）────────────────────────────────────
  routes.set('GET people', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubygxx',
      filters: [{ field: 'bmdm', value: str(query?.departmentCode) }],
      allowedFields: ['bmdm', 'ygdm'] as const,
      keyword: { fields: ['ygdm', 'ygxm', 'zw'], value: str(query?.keyword) },
      orderBy: { field: 'ygdm' },
      page, pageSize,
    });
    const depts = await deptMap();
    return {
      items: r.items.map((e) => ({
        id: String(e.ygdm ?? e._key ?? ''),
        name: String(e.ygxm ?? ''),
        department: depts.get(String(e.bmdm ?? '')) ?? '',
        position: String(e.zw ?? ''),
        hireDate: String(e.gzsj ?? '').slice(0, 10),
        baseSalary: round2(n(e.baseWages)),
        inJob: String(e.yesornotinjob ?? '1') === '1',
      })),
      total: r.total, page, pageSize,
    };
  });

  // ── 工资核对：工资单 vs 人事基数 ─────────────────────────
  routes.set('GET payroll-checks', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const period = str(query?.period);
    const store = storeOf();
    const runs = await store.list<{ lines?: Array<Record<string, unknown>>; period?: string }>('payrollRun', { limit: 200 });
    const emps = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'`, [currentTenantId()]);
    const baseMap = new Map(emps.rows.map((x) => [String(x.doc.ygdm ?? ''), n(x.doc.baseWages)]));
    const items: Array<Record<string, unknown>> = [];
    for (const run of runs) {
      if (period && String(run.doc.period ?? '') !== period) continue;
      for (const l of run.doc.lines ?? []) {
        const code = String(l.employeeCode ?? '');
        const expected = baseMap.get(code) ?? 0;
        const actual = n(l.baseWages);
        items.push({
          personId: code,
          personName: String(l.employeeName ?? ''),
          period: run.doc.period,
          expectedAmount: round2(expected),
          actualAmount: round2(actual),
          difference: round2(actual - expected),
          status: Math.abs(actual - expected) < 0.01 ? 'MATCH' : 'MISMATCH',
        });
      }
    }
    const start = (page - 1) * pageSize;
    return { items: items.slice(start, start + pageSize), total: items.length, page, pageSize };
  });

  // ── 工资偏差（按期间汇总）───────────────────────────────
  routes.set('GET payroll/variance', async (input) => {
    const { query } = asPageInput(input);
    const store = storeOf();
    const runs = await store.list<{ totalGross?: number; totalNet?: number; employeeCount?: number; period?: string }>('payrollRun', { limit: 200 });
    const period = str(query?.period);
    const items = runs
      .filter((r) => !period || String(r.doc.period ?? '') === period)
      .map((r) => ({
        period: String(r.doc.period ?? ''),
        runId: r.key,
        employeeCount: n(r.doc.employeeCount),
        totalGross: round2(n(r.doc.totalGross)),
        totalNet: round2(n(r.doc.totalNet)),
        deductionTotal: round2(n(r.doc.totalGross) - n(r.doc.totalNet)),
        avgNet: n(r.doc.employeeCount) > 0 ? round2(n(r.doc.totalNet) / n(r.doc.employeeCount)) : 0,
      }));
    return { items, total: items.length, note: '工资单来自 payrollRun；现有数据 worker 时薪/考勤无台账，偏差只做单内一致性' };
  });

  // ── 工时录入（produceWorkers 459,860）───────────────────
  routes.set('GET labor-entry/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_LABOR_ENTRY];
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${where.join(' and ')}`, args);
    const ours = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${where.join(' and ')} order by updated_at desc
        limit $3 offset $4`, [tenantId, KIND_LABOR_ENTRY, pageSize, (page - 1) * pageSize]);
    // 老工时（produceWorkers）作为历史段一并给
    // 2026-12-05 更正：note 里原写「老工时表无员工工号」是**错的**——produceWorkers.workerCode
    // 459,860/459,860 全有值，且 100% 命中 pubygxx.ygdm。只是 handler 把 employeeId 写死成了 ''。
    const persons = new Map(
      (await pool.query<{ doc: Record<string, unknown> }>(
        `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'`, [tenantId],
      )).rows.map((x) => [String(x.doc.ygdm ?? '').trim(), String(x.doc.ygxm ?? '').trim()]),
    );
    const legacy = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.produceWorkers'
        order by nullif(doc->>'startTime','') desc nulls last limit $2`, [tenantId, Math.min(50, pageSize)]);
    // 2026-12-05 修：原来 order by startTime desc 会把 startTime 为空的 2,630 行排在最前
    // （Postgres DESC 默认 NULLS FIRST），页面「日期」整列空就是这么来的——实测 457,230/459,860 行有值。
    const items = [
      ...ours.rows.map((r) => ({ id: r.key, source: 'new', ...r.doc })),
      ...legacy.rows.map((x, i) => ({
        id: `legacy-${i}`,
        source: 'legacy.full.produceWorkers',
        employeeId: String(x.doc.workerCode ?? '').trim(),
        employeeName: persons.get(String(x.doc.workerCode ?? '').trim()) ?? '',
        workOrderNo: String(x.doc.flowVouId ?? ''),
        processCode: String(x.doc.flowVouCx ?? ''),
        workDate: String(x.doc.startTime ?? '').slice(0, 10),
        hours: n(x.doc.workHour),
        startTime: String(x.doc.startTime ?? ''),
        endTime: String(x.doc.endTime ?? ''),
      })),
    ];
    return {
      items, total: Number(total.rows[0]?.c ?? 0) + legacy.rows.length, page, pageSize,
      note:
        '老工时表 produceWorkers 有工号 workerCode(459,860/459,860)与报工单号 flowVouId；'
        + '日期 457,230/459,860 有值（缺 2,630 行）；姓名按工号 join pubygxx.ygxm。新录入写 laborEntry',
    };
  });

  routes.set('POST labor-entry/create', async (input) => {
    const b = bodyOf(input);
    const employeeId = need(str(b.employeeId), 'employeeId');
    const workOrderNo = need(str(b.workOrderNo), 'workOrderNo');
    const workDate = need(str(b.workDate), 'workDate');
    const hours = n(b.hours);
    if (hours <= 0 || hours > 24) throw pageFail('INVALID_HOURS', 'hours 必须在 0..24', 400);
    // 员工必须真实存在
    const emp = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubygxx' and doc->>'ygdm'=$2`,
      [currentTenantId(), employeeId]);
    if (Number(emp.rows[0]?.c ?? 0) === 0) throw pageFail('EMPLOYEE_NOT_FOUND', `员工 ${employeeId} 不存在`, 404);
    const store = storeOf();
    const entryId = `${employeeId}:${workDate}:${workOrderNo}:${str(b.processCode) ?? ''}`;
    if (await store.has(KIND_LABOR_ENTRY, entryId)) {
      throw pageFail('ALREADY_EXISTS', `该员工当日同工单工时已录（${entryId}）`, 409);
    }
    const doc = {
      entryId, employeeId, workOrderNo,
      processCode: str(b.processCode) ?? '',
      workDate, hours: round2(hours),
      remark: str(b.remark) ?? '',
      createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_LABOR_ENTRY, entryId, doc);
    return { id: entryId, ...doc };
  });

  // ── 设计总览（wlmz 905）─────────────────────────────────
  routes.set('GET page/designOverview', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'wlmz',
      keyword: { fields: ['wlxh', 'wlmc', 'khcpmc', 'mjdm'], value: str(query?.keyword) },
      orderBy: { field: 'wlxh' },
      page, pageSize,
    });
    return {
      items: r.items.map((w) => ({
        id: String(w.wlxh ?? ''),
        title: `${String(w.wlxh ?? '')} ${String(w.wlmc ?? '')}`.trim(),
        owner: String(w.zdr ?? ''),
        status: String(w.iState ?? '') || 'UNKNOWN',
        updatedAt: String(w.updateDate ?? w.endupdate ?? ''),
        summary: `模具 ${String(w.mjdm ?? '')} · 宽度 ${n(w.produceWidth)} · 每箱 ${n(w.perBoxCount)}`,
      })),
      total: r.total, page, pageSize,
      note: 'iState 值域无字典，原样透出；空值标 UNKNOWN',
    };
  });

  // ── 设计状态分布 ────────────────────────────────────────
  routes.set('GET page/design-states', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<{ v: string; c: string }>(
      `select coalesce(nullif(doc->>'iState',''),'(未标)') v, count(*)::text c
         from records_data where tenant_id=$1 and kind='legacy.full.wlmz' group by 1 order by 2 desc`,
      [tenantId]);
    const hasQa = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.wlmz'
          and coalesce(doc->>'qaRate','') <> ''`, [tenantId]);
    return {
      items: r.rows.map((x) => ({ name: x.v, status: x.v, count: Number(x.c) })),
      total: r.rows.length,
      qaRated: Number(hasQa.rows[0]?.c ?? 0),
      note: '按 wlmz.iState 真实分布；qaRate 有值的行数单列（现有数据没有质量状态机）',
      page: Math.max(1, num((asPageInput(input).query)?.page, 1)),
      pageSize: 200,
    };
  });

  // ── 设计版本（wlPmNo 1,430）────────────────────────────
  /**
   * 排模号版本清单（designVersions）
   *
   * 数据事实（2026-12-04 实测 wlPmNo 1,430 行）：
   *   ① 1,430 行只覆盖 905 个型材 —— 每个型材都有一条 `pmNO = 'normalPmno'` 的默认记录（905 条），
   *      真实排模号只有 51 个不同值（0101/0102/A/B…），共 525 条。
   *      所以「1,430 个版本」是假象，真实是「905 个型材，其中 525 个有具体排模号」。
   *   ② pmFileName（型材文件）与 pmChangeFileName（设计变更文件）实测全为 0 条，附件一个都没有。
   *      页面如实标「无附件」，不拿 wlmz 的 pdf/pic 顶替（那是产品档案的附件，不是排模号的）。
   *   ③ pmStopFlag=1 的有 143 条，是唯一能判断"版本失效"的字段。
   */
  routes.set('GET page/designVersions', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    // all=全部 / pm-only=只看具体排模号（排除 normalPmno）/ multi=只看多排模型材 / stopped=已停用
    const view = ['pm-only', 'multi', 'stopped'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;

    const base = `
      with pm as (
        select btrim(coalesce(doc->>'wlxh','')) wlxh,
               coalesce(doc->>'pmNO','') pm_no,
               coalesce(doc->>'khdm','') customer_code,
               coalesce(doc->>'khcpmc','') customer_product,
               coalesce(doc->>'khcpbm','') customer_part_no,
               coalesce(nullif(doc->>'fixLength','')::numeric,0) fix_length,
               coalesce(nullif(doc->>'productWeight','')::numeric,0) weight,
               coalesce(doc->>'clcz','') material,
               coalesce(doc->>'heatTreat','') heat_treat,
               coalesce(nullif(doc->>'cutFlag','')::int,0) cut_flag,
               coalesce(nullif(doc->>'pmStopFlag','')::int,0) stop_flag,
               coalesce(doc->>'pmFileName','') pm_file,
               coalesce(doc->>'pmChangeFileName','') change_file,
               coalesce(nullif(doc->>'bestTccd','')::numeric,0) best_len
          from records_data where tenant_id=$1 and kind='legacy.full.wlPmNo'
      ), cnt as (
        select wlxh, count(*) filter (where pm_no <> 'normalPmno') pm_cnt from pm group by 1
      ), j as (
        select p.*, coalesce(c.pm_cnt,0) wl_pm_cnt,
               coalesce(b.doc->>'khjc', b.doc->>'khqc', '') customer_name,
               -- 2026-12-05：wlPmNo.clcz 只有 513/1430 有值，材质列常常空 → 用 wlmz.t_bjcz 兜底
               coalesce(nullif(p.material,''), m.doc->>'t_bjcz', '') material_resolved
          from pm p
          left join cnt c on c.wlxh = p.wlxh
          left join records_data b on b.tenant_id=$1 and b.kind='legacy.full.pubkhxx'
               and coalesce(b.doc->>'khdm','') = p.customer_code
          left join records_data m on m.tenant_id=$1 and m.kind='legacy.full.wlmz'
               and ltrim(coalesce(m.doc->>'wlxh',''), ':') = p.wlxh
      )`;

    const where = `where ($2::text is null or j.wlxh ilike $2::text or j.pm_no ilike $2::text
                      or j.customer_product ilike $2::text)
        and ( $3::text = 'all'
           or ($3::text = 'pm-only' and j.pm_no <> 'normalPmno')
           or ($3::text = 'multi'   and j.wl_pm_cnt > 1)
           or ($3::text = 'stopped' and j.stop_flag = 1) )`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select * from j ${where}
        order by j.wlxh, case when j.pm_no='normalPmno' then 0 else 1 end, j.pm_no
        limit $4 offset $5`,
      [tenantId, kw, view, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `${base} select count(*)::text c from j ${where}`, [tenantId, kw, view]);
    const sumR = await pool.query<{ rows: string; wl: string; pm_only: string; multi_wl: string;
      stopped: string; with_file: string }>(
      `select count(*)::text rows,
              count(distinct coalesce(doc->>'wlxh',''))::text wl,
              count(*) filter (where coalesce(doc->>'pmNO','') <> 'normalPmno')::text pm_only,
              (select count(*)::text from (
                 select coalesce(doc->>'wlxh','') w, count(*) n from records_data
                  where tenant_id=$1 and kind='legacy.full.wlPmNo'
                    and coalesce(doc->>'pmNO','') <> 'normalPmno'
                  group by 1 having count(*) > 1) t) multi_wl,
              count(*) filter (where coalesce(doc->>'pmStopFlag','')='1')::text stopped,
              count(*) filter (where coalesce(doc->>'pmFileName','')<>''
                                 or coalesce(doc->>'pmChangeFileName','')<>'')::text with_file
         from records_data where tenant_id=$1 and kind='legacy.full.wlPmNo'`,
      [tenantId]);
    const sm = sumR.rows[0];

    return {
      items: rows.rows.map((p) => ({
        id: `${p.wlxh}:${p.pm_no}`,
        productId: p.wlxh,
        productCode: p.wlxh,
        version: p.pm_no,
        isDefault: p.pm_no === 'normalPmno',
        customerCode: p.customer_code,
        customerName: p.customer_name ?? '',
        customerProduct: p.customer_product ?? '',
        customerPartNo: p.customer_part_no ?? '',
        fixLength: round2(Number(p.fix_length ?? 0)),
        bestLength: round2(Number(p.best_len ?? 0)),
        weight: round2(Number(p.weight ?? 0)),
        material: (p as { material_resolved?: string }).material_resolved ?? p.material ?? '',
        heatTreat: p.heat_treat ?? '',
        cutFlag: Number(p.cut_flag ?? 0),
        status: String(p.stop_flag) === '1' ? 'STOPPED' : 'ACTIVE',
        wlPmCount: Number(p.wl_pm_cnt ?? 0),
        hasPmFile: Boolean(p.pm_file),
        hasChangeFile: Boolean(p.change_file),
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      summary: {
        rows: Number(sm?.rows ?? 0),
        products: Number(sm?.wl ?? 0),
        realPmRows: Number(sm?.pm_only ?? 0),
        multiPmProducts: Number(sm?.multi_wl ?? 0),
        stoppedRows: Number(sm?.stopped ?? 0),
        rowsWithFile: Number(sm?.with_file ?? 0),
      },
      filters: { view, keyword: keyword || null },
      note: '1,430 条 = 905 个型材；每个型材有一条 pmNO=normalPmno 的默认记录，'
        + '其余 525 条才是具体排模号（51 个不同值）。型材文件/设计变更文件实测全为空。',
    };
  });

  // ── 工程旅程（wlmz + 工序）─────────────────────────────
  routes.set('GET page/engineeringJourney', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const wlxh = str(query?.wlxh);
    if (!wlxh) throw pageFail('MISSING_FIELD', '缺少参数 wlxh', 400);
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.wlmz' and doc->>'wlxh'=$2 limit 1`,
      [currentTenantId(), wlxh]);
    if (!r.rowCount) throw pageFail('NOT_FOUND', `物料模具 ${wlxh} 不存在`, 404);
    const pm = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.wlPmNo' and doc->>'wlxh'=$2`,
      [currentTenantId(), wlxh]);
    const gy = await pool.query<{ doc: { gydm?: string; gymc?: string; gyOrder?: number } }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx' order by (doc->>'gyOrder')::int`,
      [currentTenantId()]);
    const w = r.rows[0].doc;
    const steps = [
      { code: 'DESIGN', title: '图纸建立', status: String(w.wlxh ?? '') ? 'DONE' : 'PENDING', owner: String(w.zdr ?? ''), updatedAt: '' },
      { code: 'MOLD', title: '模具指定', status: String(w.mjdm ?? '') ? 'DONE' : 'PENDING', owner: '', updatedAt: '' },
      { code: 'PM', title: '排模号建立', status: pm.rowCount ? 'DONE' : 'PENDING', owner: '', updatedAt: '' },
      { code: 'PROCESS', title: `工艺路线（${gy.rows.length} 道）`, status: gy.rows.length ? 'DONE' : 'PENDING', owner: '', updatedAt: '' },
    ];
    const start = (page - 1) * pageSize;
    return {
      wlxh,
      productName: String(w.wlmc ?? ''),
      steps: steps.slice(start, start + pageSize),
      total: steps.length, page, pageSize,
      pmVersions: pm.rows.map((p) => String(p.doc.pmNO ?? '')),
      processRoute: gy.rows.map((g) => ({ code: String(g.doc.gydm ?? ''), name: String(g.doc.gymc ?? ''), order: n(g.doc.gyOrder) })),
    };
  });

  // ── 产品规格（wlmz 投影）───────────────────────────────
  routes.set('GET page/productSpecification', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'wlmz',
      keyword: { fields: ['wlxh', 'wlmc', 'khcpmc'], value: str(query?.keyword) },
      orderBy: { field: 'wlxh' },
      page, pageSize,
    });
    return {
      items: r.items.map((w) => ({
        id: String(w.wlxh ?? ''),
        materialCode: String(w.wlxh ?? ''),
        materialName: String(w.wlmc ?? ''),
        customerProductName: String(w.khcpmc ?? ''),
        alloy: String(w.bjcz ?? ''),
        state: String(w.hjzt ?? ''),
        width: n(w.produceWidth),
        height: n(w.produceHeight),
        length: n(w.produceLength),
        weight: n(w.productWeight),
        perBoxCount: n(w.perBoxCount),
        // 2026-12-05：wlmz 没有 lenErrScope（那是 wlPmNo 的键），长度公差在 fixLengthError（884/905 有值）
        tolerance: String(w.fixLengthError ?? w.lenErrScope ?? ''),
      })),
      total: r.total, page, pageSize,
    };
  });

  // ── 工艺路线草稿（pubgyxx 91）──────────────────────────
  routes.set('GET page/processRouteDraft', async (input) => {
    const { inputObj } = { inputObj: input };
    const { query } = asPageInput(inputObj);
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubgyxx',
      keyword: { fields: ['gydm', 'gymc', 'otherName'], value: str(query?.keyword) },
      orderBy: { field: 'gyOrder' },
      page: Math.max(1, num(query?.page, 1)),
      pageSize: Math.min(200, num(query?.pageSize, 100)),
    });
    return {
      items: r.items.map((g) => ({
        id: String(g.gydm ?? ''),
        code: String(g.gydm ?? ''),
        name: String(g.gymc ?? ''),
        alias: String(g.otherName ?? ''),
        order: n(g.gyOrder),
        category: String(g.zylx ?? ''),
        costDays: n(g.costDay),
        deptGroup: String(g.bmGroupCode ?? ''),
        stopped: String(g.stopFlag ?? '') === '1',
      })),
      total: r.total,
      note: '现有工艺表 pubgyxx 91 行即"工艺路线"本体；无草稿态，本页只读',
    };
  });

  // ── wiki 草稿（documentTask 投影）──────────────────────
  routes.set('GET page/wiki-drafts', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='documentTask'`, [tenantId]);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where tenant_id=$1 and kind='documentTask'
        order by updated_at desc limit $2 offset $3`, [tenantId, pageSize, (page - 1) * pageSize]);
    return {
      items: rows.rows.map((r) => ({
        id: r.key,
        flowId: String(r.doc.flowId ?? ''),
        title: String(r.doc.caption ?? ''),
        taskType: String(r.doc.taskType ?? ''),
        status: String(r.doc.status ?? ''),
        assignee: String(r.doc.assignee ?? ''),
        updatedAt: String(r.doc.createdAt ?? ''),
      })),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
      note: 'wiki 草稿现有数据 0 行；本页是 documentTask 的投影',
    };
  });

  routes.set('GET page/wiki-drafts/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>('documentTask', id);
    if (!cur) throw pageFail('NOT_FOUND', `wiki 草稿 ${id} 不存在`, 404);
    return { id, ...cur.doc };
  });

  // ── 导入预览（temp_* 暂存）─────────────────────────────
  routes.set('GET page/importPreview', async (input) => {
    const { query } = asPageInput(input);
    const source = str(query?.source) ?? 'store';
    const MAP: Record<string, string> = {
      order: 'temp_order', mold: 'tempMjxx', store: 'temp_store', device: 'temp_sbxx',
    };
    const table = MAP[source];
    if (!table) throw pageFail('INVALID_SOURCE', `source 只能是 ${Object.keys(MAP).join('/')}`, 400);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table,
      filters: [{ field: 'wlxh', value: str(query?.materialCode) }],
      allowedFields: ['wlxh', 'cldm', 'mjbh', 'sbdm'] as const,
      keyword: { fields: ['wlxh', 'wlmc', 'khcpdm', 'mjbh', 'sbdm'], value: str(query?.keyword) },
      page, pageSize,
    });
    // 2026-12-05：暂存行多数只有编码，规格/名称从两套主数据补（型材 wlmz / 材料 pubclxx）
    const infoMap = await materialInfoMap(pool);
    return {
      items: r.items.map((x, i) => {
        const code = String(x.wlxh ?? x.cldm ?? '');
        return {
        rowNo: (page - 1) * pageSize + i + 1,
        materialCode: code,
        materialName: String(x.wlmc ?? x.sbmc ?? '') || (infoMap.get(code)?.name ?? ''),
        spec: String(x.sbgg ?? x.mjgg ?? '') || (infoMap.get(code)?.spec ?? ''),
        unit: 'kg',
        quantity: n(x.quantity ?? x.hssl),
        status: 'staged',
        };
      }),
      total: r.total, page, pageSize,
      source: `legacy.full.${table}`,
    };
  });

  // ── 客户服务概览 ───────────────────────────────────────
  routes.set('GET page/customerService/overview', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    // 客户服务用真实客户 + 订单量估算工单（老库无客服工单表）
    const r = await pool.query<{ khdm: string; cnt: string; last: string }>(
      `select coalesce(doc->>'khdm','') khdm, count(*)::text cnt, max(coalesce(doc->>'dhsj','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.khddml' group by 1 order by 2 desc limit 20`,
      [tenantId]);
    const cust = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const nameMap = new Map(cust.rows.map((x) => [String(x.doc.khdm ?? ''), String(x.doc.khqc ?? '')]));
    const items = r.rows.map((x, i) => ({
      id: `CS-${x.khdm || i}`,
      name: nameMap.get(x.khdm) ?? x.khdm,
      category: 'order',
      status: 'active',
      responseMinutes: 0,
      satisfaction: 0,
      monthlyTickets: Number(x.cnt),
    }));
    return {
      total: items.length,
      online: items.length,
      avgResponseMinutes: 0,
      avgSatisfaction: 0,
      items,
      page: Math.max(1, num(query?.page, 1)),
      pageSize: 20,
      note: '现有数据没有客服工单表；monthlyTickets 用该客户累计订单数代替，responseMinutes/satisfaction 无数据源恒 0',
    };
  });

  // ── 退货单（xsfhdml.thbs=1，810 行）─────────────────────
  routes.set('GET page/deliveryReturn/page', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml'
          and coalesce(doc->>'thbs','') = '1'
        order by doc->>'fhrq' desc limit $2 offset $3`,
      [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml'
          and coalesce(doc->>'thbs','')='1'`, [tenantId]);
    const nos = r.rows.map((x) => String(x.doc.xsfhdh ?? '').trim()).filter(Boolean);
    const lines = nos.length ? await pool.query<{ xsfhdh: string; qty: string; cnt: string }>(
      `select btrim(doc->>'xsfhdh') xsfhdh, coalesce(sum(nullif(doc->>'fhsl','')::numeric),0)::text qty,
              count(*)::text cnt
         from records_data where tenant_id=$1 and kind='legacy.full.xsfhdnr'
           and btrim(doc->>'xsfhdh') = any($2::text[]) group by 1`, [tenantId, nos]) : { rows: [] as Array<{ xsfhdh: string; qty: string; cnt: string }> };
    const lineMap = new Map(lines.rows.map((l) => [l.xsfhdh, l]));
    const store = storeOf();
    const follows = await store.list<Record<string, unknown>>(KIND_RETURN_FOLLOWUP, { limit: 5000 });
    const fMap = new Map(follows.map((f) => [f.key, f.doc]));
    const cust = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const nameMap = new Map(cust.rows.map((x) => [String(x.doc.khdm ?? ''), String(x.doc.khqc ?? '')]));
    return {
      items: r.rows.map((x) => {
        const no = String(x.doc.xsfhdh ?? '').trim();
        const l = lineMap.get(no);
        return {
          id: no,
          shipmentNo: no,
          customerName: nameMap.get(String(x.doc.khdm ?? '')) ?? String(x.doc.khdm ?? ''),
          returnReason: '客户退货（thbs=1）',
          quantity: round2(n(l?.qty)),
          lineCount: Number(l?.cnt ?? 0),
          status: fMap.has(no) ? 'FOLLOWED_UP' : 'PENDING',
          createdAt: String(x.doc.fhrq ?? ''),
        };
      }),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      note: '退货单靠 xsfhdml.thbs=1 识别（810 行），现有数据没有独立退货单表',
    };
  });

  routes.set('POST page/deliveryReturn/followUp', async (input) => {
    const b = bodyOf(input);
    const shipmentNo = need(str(b.shipmentNo) ?? str(b.id), 'shipmentNo');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml'
          and btrim(doc->>'xsfhdh')=$2 and coalesce(doc->>'thbs','')='1'`,
      [currentTenantId(), shipmentNo.trim()]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) {
      throw pageFail('NOT_FOUND', `退货单 ${shipmentNo} 不存在（或不是退货 thbs=1）`, 404);
    }
    const store = storeOf();
    const doc = {
      shipmentNo, note: str(b.note) ?? '',
      promisedDate: str(b.promisedDate) ?? null,
      status: 'FOLLOWED_UP',
      followedAt: new Date().toISOString(), followedBy: currentTenantId(), version: '1',
    };
    await store.put(KIND_RETURN_FOLLOWUP, shipmentNo, doc);
    return { id: shipmentNo, ...doc };
  });

  // ── 价格风险计划（cjAlPrice 2,931）─────────────────────
  routes.set('GET page/priceRiskPlan', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const days = Math.min(365, num(query?.days, 30));
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cjAlPrice'
        order by doc->>'iDate' desc limit $2`, [tenantId, days + 1]);
    const rows = r.rows.map((x) => ({
      date: String(x.doc.iDate ?? ''),
      top: n(x.doc.topPrice),
      down: n(x.doc.downPrice),
    }));
    const items = rows.slice(1).map((x, i) => {
      const prev = rows[i];
      return {
        id: x.date,
        commodity: 'AL',
        unit: '元/吨',
        quantity: 0,
        avgPrice: x.down,
        marketPrice: x.top,
        exposure: round2(x.top - prev.down),
        priceChange: round2(x.down - prev.down),
        changeRate: prev.down > 0 ? Math.round(((x.down - prev.down) / prev.down) * 10000) / 100 : 0,
      };
    });
    return {
      items, total: items.length,
      note: '现有数据没有持仓量；exposure 用当日 top-down 价差表达，quantity 恒 0',
    };
  });

  routes.set('GET page/priceRiskPlan/plan', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const latest = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cjAlPrice'
        order by doc->>'iDate' desc limit 1`, [tenantId]);
    const price = n(latest.rows[0]?.doc.downPrice);
    // 资金计划：按 30/60/90 天三档，金额 = 当前库存量(吨) × 当前价
    const stock = await pool.query<{ s: string }>(
      `select coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text s from records_data
        where tenant_id=$1 and kind='legacy.full.wlGyStore'`, [tenantId]);
    const tons = round2(Number(stock.rows[0]?.s ?? 0) / 1000);
    const items = [30, 60, 90].map((d) => ({
      id: `PLAN-${d}`,
      commodity: 'AL',
      plannedAmount: round2(tons * price),
      plannedDate: addDays(new Date().toISOString().slice(0, 10), d),
      horizonDays: d,
      status: 'planned',
    }));
    return {
      items, total: items.length,
      basis: { price: round2(price), stockTons: tons, priceDate: String(latest.rows[0]?.doc.iDate ?? '') },
      note: '金额 = 当前在制结存(吨) × 最新铝价；三档期限是固定 30/60/90 天，可按需改',
      ...(str(query?.x) ? {} : {}),
    };
  });

  // ── 期货台账（新实体）──────────────────────────────────
  routes.set('GET page/futuresBook/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind=$2`, [tenantId, KIND_FUTURES_BOOK]);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where tenant_id=$1 and kind=$2 order by updated_at desc
        limit $3 offset $4`, [tenantId, KIND_FUTURES_BOOK, pageSize, (page - 1) * pageSize]);
    return {
      items: rows.rows.map((r) => ({ id: r.key, ...r.doc })),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
      note: '现有数据 futureDetails/futureReport 0 行，台账全部来自本系统记录 futuresBook',
    };
  });

  routes.set('POST page/futuresBook/create', async (input) => {
    const b = bodyOf(input);
    const contract = need(str(b.contract), 'contract');
    const direction = need(str(b.direction), 'direction');
    if (!['buy', 'sell'].includes(direction)) throw pageFail('INVALID_DIRECTION', 'direction 只能是 buy/sell', 400);
    const lots = n(b.lots);
    const price = n(b.price);
    if (lots <= 0) throw pageFail('INVALID_LOTS', 'lots 必须 > 0', 400);
    if (price <= 0) throw pageFail('INVALID_PRICE', 'price 必须 > 0', 400);
    const idem = need(str(b.idempotencyKey), 'idempotencyKey');
    const store = storeOf();
    const key = `FB-${idem}`;
    const existing = await store.get<Record<string, unknown>>(KIND_FUTURES_BOOK, key);
    if (existing) return { id: key, ...existing.doc, replayed: true };
    const doc = {
      tradeNo: key, contract, direction,
      offset: str(b.offset) ?? 'open',
      lots: round2(lots), price: round2(price),
      fee: round2(n(b.fee)),
      amount: round2(lots * price),
      tradedAt: new Date().toISOString(), tradedBy: currentTenantId(),
      idempotencyKey: idem, version: '1',
    };
    await store.insert(KIND_FUTURES_BOOK, key, doc);
    return { id: key, ...doc, replayed: false };
  });

  // ── 销售风险概览（订单未发 + 退货率）────────────────────
  routes.set('GET page/salesRiskOverview', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const agg = await pool.query<{ ordered: string; shipped: string; orders: string }>(
      `select coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text ordered,
              coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)::text shipped,
              count(distinct btrim(coalesce(doc->>'wfddbh','')))::text orders
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr'`, [tenantId]);
    const ret = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml'
          and coalesce(doc->>'thbs','')='1'`, [tenantId]);
    const allShip = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml'`, [tenantId]);
    const ordered = Number(agg.rows[0]?.ordered ?? 0);
    const shipped = Number(agg.rows[0]?.shipped ?? 0);
    const returnCount = Number(ret.rows[0]?.c ?? 0);
    const shipCount = Number(allShip.rows[0]?.c ?? 0);
    return {
      items: [
        { id: 'UNDELIVERED', metric: '未交付量(kg)', value: round2(ordered - shipped), level: ordered > 0 && (ordered - shipped) / ordered > 0.3 ? 'high' : 'normal' },
        { id: 'RETURN-RATE', metric: '退货单占比(%)', value: shipCount > 0 ? Math.round((returnCount / shipCount) * 10000) / 100 : 0, level: 'normal' },
        { id: 'ORDER-COUNT', metric: '订单数', value: Number(agg.rows[0]?.orders ?? 0), level: 'normal' },
      ],
      total: 3,
      page: Math.max(1, num(query?.page, 1)), pageSize: 20,
      source: ['legacy.full.khddnr', 'legacy.full.xsfhdml'],
    };
  });

  // ── 销售任务路由 ───────────────────────────────────────
  const salesTask = async (input: unknown) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ wfddbh: string; khdm: string; ordered: string; shipped: string; due: string }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh, '' khdm,
              coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text ordered,
              coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)::text shipped,
              max(coalesce(doc->>'jhsj','')) due
         from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
          ${kw ? "and coalesce(doc->>'wfddbh','') ilike $2" : ''}
        group by 1 having coalesce(sum(nullif(doc->>'dhsl','')::numeric),0) > coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)
        order by 5 asc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const meta = await pool.query<{ wfddbh: string; khdm: string }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh, coalesce(doc->>'khdm','') khdm
         from records_data where tenant_id=$1 and kind='legacy.full.khddml'`, [tenantId]);
    const metaMap = new Map(meta.rows.map((m) => [m.wfddbh, m.khdm]));
    const cust = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const nameMap = new Map(cust.rows.map((x) => [String(x.doc.khdm ?? ''), String(x.doc.khqc ?? '')]));
    const items = r.rows.map((x) => {
      const khdm = metaMap.get(x.wfddbh) ?? '';
      const ordered = round2(Number(x.ordered));
      const shipped = round2(Number(x.shipped));
      return {
        id: x.wfddbh,
        taskNo: x.wfddbh,
        customerName: nameMap.get(khdm) ?? khdm,
        remainQty: round2(ordered - shipped),
        deliveredRate: ordered > 0 ? Math.round((shipped / ordered) * 100) : 0,
        dueAt: x.due,
        status: shipped > 0 ? 'IN_PROGRESS' : 'PENDING',
      };
    });
    // 分页已在 SQL 层做过：这里不能再 slice，否则第 2 页起会被二次截断成空
    const totalR = await pool.query<{ c: string }>(
      `select count(*)::text c from (
         select 1 from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
          ${kw ? "and coalesce(doc->>'wfddbh','') ilike $2" : ''}
         group by btrim(coalesce(doc->>'wfddbh',''))
         having coalesce(sum(nullif(doc->>'dhsl','')::numeric),0) > coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)
       ) t`,
      kw ? [tenantId, `%${kw}%`] : [tenantId]);
    // 全量未发合计：页面写「未发合计 X 吨」不能拿当页 200 张去加（6,366 张只加到 200 张）。
    const statR = await pool.query<{ remain: string }>(
      `select coalesce(sum(ordered - shipped), 0)::text remain from (
         select coalesce(sum(nullif(doc->>'dhsl','')::numeric),0) ordered,
                coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0) shipped
           from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
            ${kw ? "and coalesce(doc->>'wfddbh','') ilike $2" : ''}
          group by btrim(coalesce(doc->>'wfddbh',''))
         having coalesce(sum(nullif(doc->>'dhsl','')::numeric),0) > coalesce(sum(nullif(doc->>'sjfhsl','')::numeric),0)
       ) t`,
      kw ? [tenantId, `%${kw}%`] : [tenantId]);
    const total = Number(totalR.rows[0]?.c ?? 0);
    return {
      items,
      total,
      page,
      pageSize,
      stats: { remainKg: round2(Number(statR.rows[0]?.remain ?? 0)), orders: total },
    };
  };
  routes.set('GET page/salesTaskRoute', salesTask);
  routes.set('GET page/salesTaskRoute/list', salesTask);

  // ── 报价详情（sailprice 74）────────────────────────────
  routes.set('GET page/quote/detail', async (input) => {
    const { query } = asPageInput(input);
    const quoteId = need(str(query?.quoteId) ?? str(query?.bjdh), 'quoteId');
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where tenant_id=$1 and kind='legacy.full.sailprice'
          and (doc->>'bjdh'=$2 or key=$2) limit 1`, [currentTenantId(), quoteId]);
    if (!r.rowCount) throw pageFail('NOT_FOUND', `报价单 ${quoteId} 不存在`, 404);
    const q = r.rows[0].doc;
    const line = {
      id: `${quoteId}-1`,
      sku: String(q.wldm ?? ''),
      name: String(q.mz ?? q.pmno ?? ''),
      spec: String(q.iLength ?? ''),
      unit: String(q.jldw ?? ''),
      quantity: n(q.bjcz, 1),
      unitPrice: n(q.materialPrice),
      amount: n(q.totalFee),
    };
    return {
      quoteId,
      quoteNo: String(q.bjdh ?? quoteId),
      customerName: String(q.khdm ?? ''),
      currency: 'CNY',
      status: String(q.zt ?? '') || 'UNKNOWN',
      createdAt: String(q.bjsj ?? ''),
      updatedAt: String(q.auditDate ?? ''),
      totalAmount: n(q.totalFee),
      lines: [line],
      note: 'sailprice 每行是一个报价明细，单头字段（客户/日期）在其上；无多行报价单结构',
    };
  });

  // ── 全局任务搜索（跨域）─────────────────────────────────
  routes.set('GET page/taskSearch', async (input) => {
    const { query } = asPageInput(input);
    const kw = str(query?.keyword);
    if (!kw) throw pageFail('MISSING_FIELD', '缺少参数 keyword', 400);
    const tenantId = currentTenantId();
    const like = `%${kw}%`;
    const orders = await pool.query<{ wfddbh: string; khdm: string }>(
      `select btrim(coalesce(doc->>'wfddbh','')) wfddbh, coalesce(doc->>'khdm','') khdm
         from records_data where tenant_id=$1 and kind='legacy.full.khddml'
          and (coalesce(doc->>'wfddbh','') ilike $2 or coalesce(doc->>'khddbh','') ilike $2) limit 10`,
      [tenantId, like]);
    const pos = await pool.query<{ cgdh: string }>(
      `select btrim(coalesce(doc->>'cgdh','')) cgdh from records_data
        where tenant_id=$1 and kind='legacy.full.cljhcgdml' and coalesce(doc->>'cgdh','') ilike $2 limit 10`,
      [tenantId, like]);
    const mats = await pool.query<{ cldm: string; clmc: string }>(
      `select doc->>'cldm' cldm, coalesce(doc->>'clmc','') clmc from records_data
        where tenant_id=$1 and kind='legacy.full.pubclxx'
          and (coalesce(doc->>'cldm','') ilike $2 or coalesce(doc->>'clmc','') ilike $2) limit 10`,
      [tenantId, like]);
    const items = [
      ...orders.rows.map((o) => ({ id: `order:${o.wfddbh}`, domain: 'order', title: `订单 ${o.wfddbh}`, subtitle: o.khdm, updatedAt: '' })),
      ...pos.rows.map((p) => ({ id: `purchase:${p.cgdh}`, domain: 'purchase', title: `采购单 ${p.cgdh}`, subtitle: '', updatedAt: '' })),
      ...mats.rows.map((m) => ({ id: `material:${m.cldm}`, domain: 'material', title: `物料 ${m.cldm}`, subtitle: m.clmc, updatedAt: '' })),
    ];
    return {
      items,
      total: items.length,
      workspaces: [{ id: 'main', name: '主工作区', owner: 'system', updatedAt: '' }],
      note: '跨域搜索：订单 / 采购单 / 物料，各取前 10',
    };
  });

  return routes;
}

/** 日期加天数（本地实现，避免引依赖）。 */
function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
