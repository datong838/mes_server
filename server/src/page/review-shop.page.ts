/**
 * review-shop.page.ts —— 评审 / 车间 / 仓库 / 设备 共 35 条路径
 *
 * 覆盖：
 *   review/items、review/decision、review/business-browse、review-stage/browse
 *   walkthrough/items、walkthrough/review
 *   drafts、drafts/{}、drafts/handoff
 *   mobile/tasks、mobile/tasks/{}/complete、tasks
 *   shift-handoff、shop-floor/tasks
 *   shop-material-pick-drafts、.../submit、.../{}
 *   page/shopMaterialUse、page/shopStartCheck
 *   warehouse/options、warehouse/review
 *   page/product-flow-balance、page/resource-load
 *   equipment/fault-draft、equipment/fault-journey、page/equipmentAvailability
 *   actual-observation
 *   production/shortage-review、.../{}/ack
 *   page/workOrderSummary、page/shiftTaskProgress、page/task-preparation、page/unstartedDemand
 *   page/operationLog、page/reportPreview、page/reportColumnsDraft、page/ruleComparison、page/periodReopen
 *
 * ## 数据来源与"派生"说明
 * 这些页面大多是**聚合视图**，老库没有对应表。每个端点都注明它是"读真实表"还是"派生"：
 *   · 读真实表：review/items（采购单+物料需求待审）、warehouse/options（库位 43）、
 *     shop-material-pick-drafts（材料出库 31,814）、production/shortage-review（需求 vs 结存）
 *   · 派生：review-stage（按状态计数）、walkthrough（按订单步骤）、product-flow-balance（入库-出库-结存）
 *   · 新实体：review/decision、drafts、mobile tasks、equipment fault、shop picks
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { materialInfoMap } from './material-names.js';
import { createJsonStore } from '../db/json-store.js';
import { RECORD_COLUMN_LABELS } from './report-column-labels.js';

export interface ReviewShopRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const REVIEW_SHOP_PAGES: ReviewShopRouteDef[] = [
  { path: 'review/items', method: 'GET', kind: 'query' },
  { path: 'review/decision', method: 'POST', kind: 'command' },
  { path: 'review/business-browse', method: 'GET', kind: 'query' },
  { path: 'review-stage/browse', method: 'GET', kind: 'query' },
  { path: 'walkthrough/items', method: 'GET', kind: 'query' },
  { path: 'walkthrough/review', method: 'POST', kind: 'command' },
  { path: 'drafts', method: 'GET', kind: 'query' },
  { path: 'drafts/{}', method: 'GET', kind: 'query' },
  { path: 'drafts/handoff', method: 'POST', kind: 'command' },
  { path: 'mobile/tasks', method: 'GET', kind: 'query' },
  { path: 'mobile/tasks/{}/complete', method: 'POST', kind: 'command' },
  { path: 'tasks', method: 'GET', kind: 'query' },
  { path: 'shift-handoff', method: 'GET', kind: 'query' },
  { path: 'shop-floor/tasks', method: 'GET', kind: 'query' },
  { path: 'shop-material-pick-drafts', method: 'GET', kind: 'query' },
  { path: 'shop-material-pick-drafts/submit', method: 'POST', kind: 'command' },
  { path: 'shop-material-pick-drafts/{}', method: 'GET', kind: 'query' },
  { path: 'page/shopMaterialUse', method: 'GET', kind: 'query' },
  { path: 'page/shopStartCheck', method: 'GET', kind: 'query' },
  { path: 'warehouse/options', method: 'GET', kind: 'query' },
  { path: 'warehouse/review', method: 'POST', kind: 'command' },
  { path: 'page/product-flow-balance', method: 'GET', kind: 'query' },
  { path: 'page/resource-load', method: 'GET', kind: 'query' },
  { path: 'equipment/fault-draft', method: 'POST', kind: 'command' },
  { path: 'equipment/fault-journey', method: 'GET', kind: 'query' },
  { path: 'page/equipmentAvailability', method: 'GET', kind: 'query' },
  { path: 'actual-observation', method: 'GET', kind: 'query' },
  { path: 'production/shortage-review', method: 'GET', kind: 'query' },
  { path: 'production/shortage-review/{}/ack', method: 'POST', kind: 'command' },
  { path: 'page/workOrderSummary', method: 'GET', kind: 'query' },
  { path: 'page/shiftTaskProgress', method: 'GET', kind: 'query' },
  { path: 'page/task-preparation', method: 'GET', kind: 'query' },
  { path: 'page/unstartedDemand', method: 'GET', kind: 'query' },
  { path: 'page/operationLog', method: 'GET', kind: 'query' },
  { path: 'page/reportPreview', method: 'GET', kind: 'query' },
  { path: 'page/reportColumnsDraft', method: 'GET', kind: 'query' },
  { path: 'page/ruleComparison', method: 'GET', kind: 'query' },
  { path: 'page/periodReopen', method: 'GET', kind: 'query' },
];

export const KIND_REVIEW_DECISION = 'reviewDecision';
export const KIND_MOBILE_TASK = 'mobileTask';
export const KIND_SHOP_PICK = 'shopMaterialPickDraft';
export const KIND_EQUIP_FAULT = 'equipmentFault';
export const KIND_SHORTAGE_ACK = 'productionShortageAck';
export const KIND_PERIOD_REOPEN = 'periodReopenRequest';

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

/**
 * 老库日期规整：只保留 YYYY-MM-DD；1900 年这种占位值视为未填（返回空串），
 * 避免页面把 1900-01-01 当成真实交期排在最前。
 */
function left_date(v: unknown): string {
  const s = String(v ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  return s.slice(0, 4) < '2000' ? '' : s;
}

export function createReviewShopHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 待审事项：采购已提交 + 物料需求未批 ─────────────────
  routes.set('GET review/items', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const items: Array<Record<string, unknown>> = [];
    // 新采购单（status=submitted）
    const po = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where tenant_id=$1 and kind='purchaseOrder'
          and doc->>'status'='submitted' order by updated_at desc limit $2`,
      [tenantId, pageSize]);
    for (const r of po.rows) {
      items.push({
        id: `po:${r.key}`, title: `采购单 ${r.key}`, status: 'pending',
        submittedBy: String((r.doc as { requestedBy?: string }).requestedBy ?? ''),
        submittedAt: String((r.doc as { orderedOn?: string }).orderedOn ?? ''),
        summary: `供应商 ${String((r.doc as { supplierCode?: string }).supplierCode ?? '')}`,
        businessType: 'purchase',
      });
    }
    // 物料需求未批（iState=01，25 行）
    const need1 = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.materialNeedDetails'
          and coalesce(doc->>'iState','')='01' order by doc->>'needDate' limit $2`,
      [tenantId, pageSize]);
    for (const [i, r] of need1.rows.entries()) {
      items.push({
        id: `need:${String(r.doc.sqdh ?? '')}-${String(r.doc.cx ?? i + 1)}`,
        title: `物料需求 ${String(r.doc.sqdh ?? '')} 行 ${String(r.doc.cx ?? '')}`,
        status: 'pending', submittedBy: '', submittedAt: String(r.doc.needDate ?? ''),
        summary: `物料 ${String(r.doc.cldm ?? '')} 需求 ${n(r.doc.needQuantity)}`,
        businessType: 'materialNeed',
      });
    }
    const start = (page - 1) * pageSize;
    return {
      items: items.slice(start, start + pageSize), total: items.length, page, pageSize,
      sources: ['purchaseOrder(status=submitted)', 'materialNeedDetails(iState=01)', 'materialNeedCata(status=01)'],
    };
  });

  routes.set('POST review/decision', async (input) => {
    const b = bodyOf(input);
    const id = need(str(b.id), 'id');
    const decision = need(str(b.decision), 'decision');
    if (!['approve', 'reject'].includes(decision)) {
      throw pageFail('INVALID_DECISION', 'decision 只能是 approve/reject', 400);
    }
    const store = storeOf();
    const doc = {
      reviewId: id, decision,
      comment: str(b.comment) ?? '',
      reviewedAt: new Date().toISOString(), reviewedBy: currentTenantId(), version: '1',
    };
    await store.put(KIND_REVIEW_DECISION, id, doc);
    return { id, ...doc };
  });

  // ── 业务浏览（按业务类型分组）──────────────────────────
  routes.set('GET review/business-browse', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const groups = await Promise.all([
      pool.query<{ c: string }>(`select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.khddml'`, [tenantId]),
      pool.query<{ c: string }>(`select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdml'`, [tenantId]),
      pool.query<{ c: string }>(`select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.materialNeedCata'`, [tenantId]),
      pool.query<{ c: string }>(`select count(*)::text c from records_data where tenant_id=$1 and kind='purchaseOrder'`, [tenantId]),
      pool.query<{ c: string }>(`select count(*)::text c from records_data where tenant_id=$1 and kind='documentTask'`, [tenantId]),
    ]);
    const defs = [
      ['order', '订单', groups[0]], ['purchase', '采购单', groups[1]],
      ['materialNeed', '物料需求', groups[2]], ['purchaseDraft', '采购草稿', groups[3]],
      ['document', '文档任务', groups[4]],
    ] as const;
    const items = defs.map(([code, name, res]) => ({
      id: code, businessType: code, title: name,
      status: 'open', owner: '', updatedAt: '',
      count: Number(res.rows[0]?.c ?? 0),
    }));
    const start = (page - 1) * pageSize;
    return { items: items.slice(start, start + pageSize), total: items.length, page, pageSize };
  });

  // ── 阶段浏览（按状态计数）─────────────────────────────
  routes.set('GET review-stage/browse', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const cnt = await pool.query<{ st: string; c: string }>(
      `select coalesce(doc->>'status','unknown') st, count(*)::text c from records_data
        where tenant_id=$1 and kind='purchaseOrder' group by 1`, [tenantId]);
    const stages = [
      { code: 'draft', name: '草稿' }, { code: 'submitted', name: '待审' },
      { code: 'approved', name: '已审' }, { code: 'closed', name: '已关闭' },
    ];
    const map = new Map(cnt.rows.map((x) => [x.st, Number(x.c)]));
    const items = stages.map((s) => ({ code: s.code, name: s.name, count: map.get(s.code) ?? 0 }));
    return {
      items, total: items.length,
      stageOptions: stages,
      page: Math.max(1, num(query?.page, 1)), pageSize: 20,
      note: '阶段 = purchaseOrder 的真实状态机（draft/submitted/approved/closed）',
    };
  });

  // ── 巡检项（按订单 4 步走查派生）───────────────────────
  routes.set('GET walkthrough/items', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const stages = [
      ['ORDER', '订单确认'], ['TECH', '技术评审'], ['PROD', '产能确认'], ['DISPATCH', '交付确认'],
    ];
    const store = storeOf();
    const visits = await store.list<Record<string, unknown>>('orderWalkthrough', { limit: 5000 });
    const visited = new Set(visits.map((v) => String((v.doc as { stepCode?: string }).stepCode ?? '')));
    // 「更新时间」取该阶段最近一次评审记录的时间（页面自己写进去的真实时间），没有记录就空
    const reviews = await store.list<Record<string, unknown>>('walkthroughReview', { limit: 5000 });
    const lastReview = new Map<string, { decision: string; at: string }>();
    for (const rv of reviews) {
      const doc = rv.doc as { stage?: string; decision?: string; reviewedAt?: string };
      const stage = String(doc.stage ?? '');
      const at = String(doc.reviewedAt ?? '');
      if (!stage || !at) continue;
      const prev = lastReview.get(stage);
      if (!prev || at > prev.at) lastReview.set(stage, { decision: String(doc.decision ?? ''), at });
    }
    // 页面点「通过/驳回/阻塞」写的是 walkthroughReview，而状态原来只看 orderWalkthrough（按订单的走查），
    // 结果评审完状态仍是 pending。这里以最近一次评审结论为准，没有评审才退回「有没有订单走过」。
    const DECISION_STATUS: Record<string, string> = { pass: 'passed', fail: 'failed', block: 'blocked' };
    const orders = await pool.query<{ c: string }>(
      `select count(distinct btrim(coalesce(doc->>'wfddbh','')))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'`, [tenantId]);
    const totalOrders = Number(orders.rows[0]?.c ?? 0);
    const items: Array<Record<string, unknown>> = [];
    for (const [code, name] of stages) {
      const doneCount = visits.filter((v) => String((v.doc as { stepCode?: string }).stepCode ?? '') === code).length;
      const lr = lastReview.get(code);
      const status = (lr && DECISION_STATUS[lr.decision]) || (visited.has(code) ? 'passed' : 'pending');
      items.push({
        id: `WT-${code}`, stage: code, title: name,
        status,
        owner: '', updatedAt: lr?.at ?? '',
        visitedCount: doneCount, orderCount: totalOrders,
      });
    }
    const start = (page - 1) * pageSize;
    const passed = items.filter((x) => x.status === 'passed').length;
    const failed = items.filter((x) => x.status === 'failed').length;
    const blocked = items.filter((x) => x.status === 'blocked').length;
    return {
      items: items.slice(start, start + pageSize), total: items.length, page, pageSize,
      summary: {
        total: items.length, passed, failed, blocked,
        pending: items.length - passed - failed - blocked,
        passRate: items.length ? Math.round((passed / items.length) * 100) : 0,
        orderCount: totalOrders,
      },
    };
  });

  routes.set('POST walkthrough/review', async (input) => {
    const b = bodyOf(input);
    const stage = need(str(b.stage) ?? str(b.id), 'stage');
    const decision = need(str(b.decision), 'decision');
    if (!['pass', 'fail', 'block'].includes(decision)) {
      throw pageFail('INVALID_DECISION', 'decision 只能是 pass/fail/block', 400);
    }
    const store = storeOf();
    const key = `WT-${stage}`;
    const doc = {
      stage, decision,
      note: str(b.note) ?? '',
      reviewedAt: new Date().toISOString(), reviewedBy: currentTenantId(), version: '1',
    };
    await store.put('walkthroughReview', key, doc);
    return { id: key, ...doc };
  });

  // ── 草稿箱（跨实体聚合）───────────────────────────────
  routes.set('GET drafts', async (input) => {
    const { query } = pageQueryOf(input);
    const page = Math.max(1, num(query.page, 1));
    const pageSize = Math.min(200, num(query.pageSize, 20));
    const tenantId = currentTenantId();
    const KINDS: Array<[string, string]> = [
      ['purchaseOrder', '采购草稿'], ['purchaseRequest', '请购草稿'], ['equipmentRepair', '设备报修草稿'],
      ['masterImportDraft', '主数据导入草稿'], ['payrollRun', '工资单'], ['invoiceSheet', '开票草稿'],
    ];
    const items: Array<Record<string, unknown>> = [];
    for (const [kind, label] of KINDS) {
      const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
        `select key, doc from records_data where tenant_id=$1 and kind=$2
            and (doc->>'status' in ('draft','calculated') or doc->>'status' is null)
          order by updated_at desc limit 50`, [tenantId, kind]);
      for (const row of r.rows) {
        items.push({
          id: `${kind}:${row.key}`, kind, label,
          status: String(row.doc.status ?? 'draft'),
          updatedAt: '',
          summary: `${kind} ${row.key}`,
        });
      }
    }
    const start = (page - 1) * pageSize;
    return { items: items.slice(start, start + pageSize), total: items.length, page, pageSize };
  });

  routes.set('GET drafts/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'id');
    const [kind, ...rest] = id.split(':');
    const key = rest.join(':');
    if (!kind || !key) throw pageFail('INVALID_ID', `id 形状应为 <kind>:<key>：${id}`, 400);
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(kind, key);
    if (!cur) throw pageFail('NOT_FOUND', `草稿 ${id} 不存在`, 404);
    return { id, kind, key, doc: cur.doc };
  });

  routes.set('POST drafts/handoff', async (input) => {
    const b = bodyOf(input);
    const id = need(str(b.id), 'id');
    const toUser = need(str(b.toUser), 'toUser');
    const store = storeOf();
    const key = `HO-${id}`;
    const doc = {
      draftId: id, toUser,
      note: str(b.note) ?? '',
      handedAt: new Date().toISOString(), handedBy: currentTenantId(), version: '1',
    };
    await store.put('draftHandoff', key, doc);
    return { id: key, ...doc };
  });

  // ── 移动任务 ──────────────────────────────────────────
  routes.set('GET mobile/tasks', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const items: Array<Record<string, unknown>> = [];
    // 移动端任务 = 待审批 + 未完成报工（真实来源）
    const approvals = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where tenant_id=$1 and kind='purchaseOrder'
          and doc->>'status'='submitted' limit 50`, [tenantId]);
    for (const r of approvals.rows) {
      items.push({ id: `APPROVE:${r.key}`, taskType: 'approve', title: `审批采购单 ${r.key}`, status: 'open', updatedAt: '' });
    }
    const own = await storeOf().list<Record<string, unknown>>(KIND_MOBILE_TASK, { limit: 200 });
    for (const r of own) {
      items.push({ id: String(r.key), taskType: String((r.doc as { taskType?: string }).taskType ?? 'manual'), title: String((r.doc as { title?: string }).title ?? ''), status: String((r.doc as { status?: string }).status ?? 'open'), updatedAt: '' });
    }
    const start = (page - 1) * pageSize;
    return { items: items.slice(start, start + pageSize), total: items.length, page, pageSize };
  });

  routes.set('POST mobile/tasks/{}/complete', async (input) => {
    const id = need(paramsOf(input)['0'], 'taskId');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_MOBILE_TASK, id);
    if (!cur) {
      // 审批类任务：直接写完成记录（审批本身走 review/decision）
      await store.insert(KIND_MOBILE_TASK, id, {
        taskId: id, status: 'completed',
        completedAt: new Date().toISOString(), completedBy: currentTenantId(), version: '1',
      });
      return { id, status: 'completed' };
    }
    if (String(cur.doc.status) === 'completed') return { id, status: 'completed', replayed: true };
    const next = String(Number(cur.doc.version ?? 1) + 1);
    await store.patch(KIND_MOBILE_TASK, id, String(cur.doc.version ?? 1), (d) => ({
      ...(d as Record<string, unknown>), status: 'completed',
      completedAt: new Date().toISOString(), version: next,
    }));
    return { id, status: 'completed' };
  });

  // ── 任务总览 ──────────────────────────────────────────
  routes.set('GET tasks', async (input) => {
    const r = await routes.get('GET mobile/tasks')!(input);
    const j = r as { items: Array<Record<string, unknown>>; total: number };
    return { items: j.items, total: j.total, workspaces: [{ id: 'default', name: '默认工作区', owner: '', updatedAt: '' }] };
  });

  // ── 交接班（produceWorkers 按班次聚合）─────────────────
  routes.set('GET shift-handoff', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const r = await pool.query<{ work_day: string; cnt: string; hours: string; vouchers: string }>(
      `select left(coalesce(doc->>'startTime',''),10) as work_day, count(*)::text cnt,
              coalesce(sum(nullif(doc->>'workHour','')::numeric),0)::text hours,
              count(distinct coalesce(doc->>'flowVouId',''))::text vouchers
         from records_data where tenant_id=$1 and kind='legacy.full.produceWorkers'
        group by 1 order by 1 desc limit $2 offset $3`,
      [tenantId, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `select count(distinct left(coalesce(doc->>'startTime',''),10))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.produceWorkers'`, [tenantId]);
    return {
      items: r.rows.map((x) => ({
        id: x.work_day, shiftDate: x.work_day,
        recordCount: Number(x.cnt), totalHours: round2(Number(x.hours)),
        voucherCount: Number(x.vouchers),
        status: 'closed',
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      note: '现有数据没有交接班表；按 produceWorkers.startTime 日期聚合工时作为班次记录',
    };
  });

  // ── 车间任务（完工明细按产品×工序）──────────────────────
  routes.set('GET shop-floor/tasks', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ pmno: string; gydm: string; kg: string; cnt: string }>(
      `select coalesce(doc->>'pmno','') pmno, coalesce(doc->>'gydm','') gydm,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg, count(*)::text cnt
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and coalesce(doc->>'pmno','') <> ''
          ${kw ? "and coalesce(doc->>'pmno','') ilike $2" : ''}
        group by 1,2 order by 3 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `select count(*)::text c from (select 1 from records_data where tenant_id=$1
         and kind='legacy.full.produceFinishDetails' and coalesce(doc->>'pmno','') <> ''
        group by coalesce(doc->>'pmno',''), coalesce(doc->>'gydm','')) t`, [tenantId]);
    const gy = await pool.query<{ doc: { gydm?: string; gymc?: string } }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx'`, [tenantId]);
    const gyMap = new Map(gy.rows.map((x) => [String(x.doc.gydm ?? ''), String(x.doc.gymc ?? '')]));
    return {
      items: r.rows.map((x) => ({
        taskId: `${x.pmno}:${x.gydm}`,
        opCardNo: `${x.pmno}-${x.gydm}`,
        productCode: x.pmno, productName: x.pmno,
        planQty: 0, doneQty: round2(Number(x.kg)),
        status: 'done', stationCode: gyMap.get(x.gydm) ?? x.gydm,
        recordCount: Number(x.cnt),
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
    };
  });

  // ── 领料单台账（新系统草稿 + 老库材料出库按单号聚合）────
  // 分页口径（2026-12-04 修）：原实现 legacy 段用 `limit pageSize` 再 slice，
  // 只有 page=1 有行，翻页必空。改为：先算新系统草稿条数占掉前面几行，
  // 老库段按剩余偏移取，总数 = 两段之和，分页是真分页。
  routes.set('GET shop-material-pick-drafts', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const store = storeOf();
    const ours = await store.list<Record<string, unknown>>(KIND_SHOP_PICK, { limit: 2000 });
    const oursItems: Array<Record<string, unknown>> = ours.map((r) => ({
      id: r.key, kind: 'ours', ...(r.doc as Record<string, unknown>), lines: undefined,
    }));
    const legacyTotalR = await pool.query<{ c: string }>(
      `select count(distinct btrim(coalesce(doc->>'ckdh','')))::text c
         from records_data where tenant_id=$1 and kind='legacy.full.clckdnr'`, [tenantId]);
    const legacyTotal = Number(legacyTotalR.rows[0]?.c ?? 0);
    // 新系统草稿排在前面，老库段接在后面
    const legacyOffset = Math.max(0, (page - 1) * pageSize - oursItems.length);
    const legacyLimit = Math.max(0, pageSize - (page === 1 ? oursItems.length : 0));
    const legacy = legacyLimit === 0
      ? { rows: [] as Array<{ ckdh: string; cnt: string; kg: string; last: string; cklx: string; gy: string; pickers: string }> }
      : await pool.query<{ ckdh: string; cnt: string; kg: string; last: string; cklx: string; gy: string; pickers: string }>(
          `select btrim(coalesce(doc->>'ckdh','')) ckdh, count(*)::text cnt,
                  coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text kg,
                  max(coalesce(doc->>'lysj','')) last,
                  max(coalesce(doc->>'cklx','')) cklx,
                  max(coalesce(doc->>'hygxdm','')) gy,
                  string_agg(distinct coalesce(doc->>'lyrdm',''), ',') pickers
             from records_data where tenant_id=$1 and kind='legacy.full.clckdnr'
            group by 1 order by 4 desc nulls last, 1 limit $2 offset $3`,
          [tenantId, legacyLimit, legacyOffset]);
    // 领用人是工号（clckdnr.lyrdm 100% 有值），用 pubygxx 映射姓名
    const pickerCodes = new Set<string>();
    for (const row of legacy.rows) {
      for (const c of String(row.pickers ?? '').split(',')) {
        if (c.trim()) pickerCodes.add(c.trim());
      }
    }
    const nameMap = new Map<string, string>();
    if (pickerCodes.size > 0) {
      const emp = await pool.query<{ ygdm: string; ygxm: string }>(
        `select doc->>'ygdm' ygdm, doc->>'ygxm' ygxm from records_data
          where tenant_id=$1 and kind='legacy.full.pubygxx' and doc->>'ygdm' = any($2::text[])`,
        [tenantId, [...pickerCodes]]);
      for (const e of emp.rows) nameMap.set(String(e.ygdm), String(e.ygxm ?? ''));
    }
    const items: Array<Record<string, unknown>> = [...oursItems];
    for (const x of legacy.rows) {
      const pickers = String(x.pickers ?? '')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean)
        .map((c) => nameMap.get(c) || c)
        .join('、');
      items.push({
        id: `legacy:${x.ckdh}`, kind: 'legacy', draftId: x.ckdh,
        workOrderNo: '', picker: pickers, status: 'closed',
        lineCount: Number(x.cnt), totalKg: round2(Number(x.kg)),
        updatedAt: x.last, processName: x.gy, outboundType: x.cklx, lines: [],
      });
    }
    return {
      items: items.slice(0, pageSize),
      total: oursItems.length + legacyTotal, page, pageSize,
      note: '新系统领料草稿在前、现有材料出库单（clckdnr 按 ckdh 聚合）在后；现有数据没有工单号，领用人取 lyrdm 映射姓名',
    };
  });

  routes.set('POST shop-material-pick-drafts/submit', async (input) => {
    const b = bodyOf(input);
    const workOrderNo = need(str(b.workOrderNo), 'workOrderNo');
    const picker = str(b.picker) ?? currentTenantId();
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '领料至少一行', 400);
    const tenantId = currentTenantId();
    const lines: Array<Record<string, unknown>> = [];
    for (const [i, l] of rawLines.entries()) {
      const materialCode = need(str(l.materialCode), `lines[${i}].materialCode`);
      const qty = n(l.quantity);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${i}].quantity 必须 > 0`, 400);
      // 物料必须在 pubclxx（4,926）
      const hit = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubclxx' and doc->>'cldm'=$2`,
        [tenantId, materialCode]);
      if (Number(hit.rows[0]?.c ?? 0) === 0) {
        throw pageFail('MATERIAL_NOT_FOUND', `lines[${i}] 物料 ${materialCode} 不存在`, 404);
      }
      lines.push({ materialCode, materialName: str(l.materialName) ?? '', quantity: round2(qty), unit: str(l.unit) ?? 'kg', remark: str(l.remark) ?? '' });
    }
    const store = storeOf();
    const draftId = str(b.draftId) ?? `PICK-${Date.now()}`;
    if (await store.has(KIND_SHOP_PICK, draftId)) {
      throw pageFail('ALREADY_EXISTS', `领料草稿 ${draftId} 已存在`, 409);
    }
    const doc = {
      draftId, workOrderNo, picker, lines, status: 'submitted',
      updatedAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_SHOP_PICK, draftId, doc);
    return { ...doc, id: draftId };
  });

  routes.set('GET shop-material-pick-drafts/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'draftId');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_SHOP_PICK, id);
    if (!cur) throw pageFail('NOT_FOUND', `领料草稿 ${id} 不存在`, 404);
    return { id, ...cur.doc };
  });

  // ── 车间用料 / 开工检查 ───────────────────────────────
  routes.set('GET page/shopMaterialUse', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const r = await pool.query<{ cldm: string; kg: string; cnt: string; last: string }>(
      `select coalesce(doc->>'cldm','') cldm, coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text kg,
              count(*)::text cnt, max(coalesce(doc->>'lysj','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.clckdnr'
        group by 1 order by 2 desc limit $2 offset $3`,
      [tenantId, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'cldm',''))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.clckdnr'`, [tenantId]);
    return {
      items: r.rows.map((x) => ({
        id: x.cldm, materialCode: x.cldm, usedKg: round2(Number(x.kg)),
        ticketCount: Number(x.cnt), lastUsedAt: x.last,
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
    };
  });

  routes.set('GET page/shopStartCheck', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    // 开工检查项：设备可用 + 模具在库 + 物料齐套（三项都来自真实数据）
    const eq = await pool.query<{ total: string; usable: string }>(
      `select count(*)::text total,
              count(*) filter (where coalesce(doc->>'endDate','')='')::text usable
         from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx'`, [tenantId]);
    const mold = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'mjbh',''))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.mjsyjl'`, [tenantId]);
    const shortage = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.clxx'
          and coalesce(nullif(doc->>'stopFlag','')::numeric,0) = 1`, [tenantId]);
    const items = [
      { id: 'EQ', name: '设备可用', status: Number(eq.rows[0]?.usable ?? 0) > 0 ? 'pass' : 'fail', detail: `${eq.rows[0]?.usable ?? 0}/${eq.rows[0]?.total ?? 0} 台未停用` },
      { id: 'MOLD', name: '模具在册', status: Number(mold.rows[0]?.c ?? 0) > 0 ? 'pass' : 'fail', detail: `${mold.rows[0]?.c ?? 0} 个模具` },
      { id: 'MAT', name: '物料无停用', status: Number(shortage.rows[0]?.c ?? 0) === 0 ? 'pass' : 'warn', detail: `${shortage.rows[0]?.c ?? 0} 个停用物料` },
    ];
    const start = 0;
    return {
      items: items.slice(start, start + 20), total: items.length,
      ready: items.every((x) => x.status === 'pass'),
      page: Math.max(1, num(query?.page, 1)), pageSize: 20,
      note: '三个检查项全部来自真实表计数：pubsbxx / mjsyjl / clxx',
    };
  });

  // ── 仓库选项（库位 43）────────────────────────────────
  routes.set('GET warehouse/options', async (input) => {
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubStorePosition',
      page: 1, pageSize: 500,
      orderBy: { field: 'storeName' },
    });
    const store = storeOf();
    const retired = await store.list<Record<string, unknown>>('location', { limit: 2000 });
    const retiredSet = new Set(retired.filter((x) => (x.doc as { retired?: boolean }).retired).map((x) => x.key));
    return {
      items: r.items.map((x) => ({
        id: String(x.positionName ?? x._key ?? ''),
        code: String(x.positionName ?? ''),
        name: String(x.positionName ?? ''),
        kind: 'position',
        storeName: String(x.storeName ?? ''),
        enabled: !retiredSet.has(String(x.positionName ?? '')),
      })),
      total: r.total,
      note: 'pubStorePosition 43 行；enabled=false 表示在 location 实体里被停用过',
    };
  });

  routes.set('POST warehouse/review', async (input) => {
    const b = bodyOf(input);
    const targetId = need(str(b.targetId), 'targetId');
    const requestId = need(str(b.requestId), 'requestId');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubStorePosition' and doc->>'positionName'=$2`,
      [currentTenantId(), targetId]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `库位 ${targetId} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>('warehouseReview', requestId);
    if (existing) return { ...existing.doc, replayed: true };
    const doc = {
      requestId, targetId, kind: str(b.kind) ?? 'position',
      operator: str(b.operator) ?? currentTenantId(),
      status: 'submitted',
      submittedAt: new Date().toISOString(), version: '1',
    };
    await store.insert('warehouseReview', requestId, doc);
    return { ...doc, replayed: false };
  });

  // ── 产品流转平衡（期初+入-出=期末）────────────────────
  /**
   * 物料收发平衡（不可按物料展开，原因见下）
   *
   * 编码断层（2026-12-04 实测，这决定了本页只能给全库与月度，不能给"按物料平衡表"）：
   *   · 入库 clrkdnr / 出库 clckdnr 用的是 **材料代码 cldm**（3,225 / 3,347 个，原料视角：铝棒、纸箱）
   *   · 结存 wlGyStore 用的是 **型材型号 wlxh**（585 个，产品视角：边条、内管）
   *   · pubclxx 只有 cldm、wlmz 只有 wlxh，两表没有桥接键 —— 强行按"物料"join 只能猜。
   *   所以本页给全库合计 + 按月的收发趋势；把三个口径混成一张"按物料"表就是造假。
   *
   * 平衡口径：期初由 期末−入+出 反推（老库无期初快照），单位 kg，三者同口径（实测差额 0）。
   */
  routes.set('GET page/product-flow-balance', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const inR = await pool.query<{ s: string }>(
      `select coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text s from records_data
        where tenant_id=$1 and kind='legacy.full.clrkdnr'`, [tenantId]);
    const outR = await pool.query<{ s: string }>(
      `select coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text s from records_data
        where tenant_id=$1 and kind='legacy.full.clckdnr'`, [tenantId]);
    const closeR = await pool.query<{ s: string; n: string }>(
      `select coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text s,
              count(distinct coalesce(doc->>'wlxh',''))::text n
         from records_data where tenant_id=$1 and kind='legacy.full.wlGyStore'`, [tenantId]);
    const inflow = round2(Number(inR.rows[0]?.s ?? 0));
    const outflow = round2(Number(outR.rows[0]?.s ?? 0));
    const closing = round2(Number(closeR.rows[0]?.s ?? 0));
    const opening = round2(closing - inflow + outflow);

    // 月度收发：入库按 rksj、出库按 lysj，各自真实日期
    // 入库日期在单头 clrkdml.rksj 上（明细行没有 rksj），必须 join 单头取月份
    const inMonth = await pool.query<{ m: string; qty: string; cnt: string }>(
      `select left(coalesce(m.doc->>'rksj',''),7) m,
              coalesce(sum(nullif(r.doc->>'sl','')::numeric),0)::text qty,
              count(distinct coalesce(r.doc->>'rkdh',''))::text cnt
         from records_data r
         join records_data m on m.tenant_id=r.tenant_id and m.kind='legacy.full.clrkdml'
              and btrim(m.doc->>'rkdh') = btrim(r.doc->>'rkdh')
        where r.tenant_id=$1 and r.kind='legacy.full.clrkdnr'
          and coalesce(m.doc->>'rksj','') <> '' group by 1`, [tenantId]);
    const outMonth = await pool.query<{ m: string; qty: string; cnt: string }>(
      `select left(coalesce(doc->>'lysj',''),7) m,
              coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty,
              count(distinct coalesce(doc->>'ckdh',''))::text cnt
         from records_data where tenant_id=$1 and kind='legacy.full.clckdnr'
          and coalesce(doc->>'lysj','') <> '' group by 1`, [tenantId]);

    const monthMap = new Map<string, { inQty: number; inOrders: number; outQty: number; outOrders: number }>();
    const touch = (m: string) => {
      const cur = monthMap.get(m) ?? { inQty: 0, inOrders: 0, outQty: 0, outOrders: 0 };
      monthMap.set(m, cur);
      return cur;
    };
    for (const r of inMonth.rows) {
      if (!/^\d{4}-\d{2}$/.test(r.m)) continue;
      const cur = touch(r.m);
      cur.inQty = round2(Number(r.qty));
      cur.inOrders = Number(r.cnt);
    }
    for (const r of outMonth.rows) {
      if (!/^\d{4}-\d{2}$/.test(r.m)) continue;
      const cur = touch(r.m);
      cur.outQty = round2(Number(r.qty));
      cur.outOrders = Number(r.cnt);
    }
    // 材质维度：结存 wlGyStore 是「型材号+工序」，型材号→合金牌号取自 khddnr.clcz（同一型材取订单最多的那个牌号）。
    // 这是老库唯一能拿到的桥：材料码(clrkdnr/clckdnr)里没有合金牌号，型材号里有（间接）。
    // 因此材质级只能给「期末在制」，投入棒/产出/废料/成品率四列无源 —— 前端显示 —，不补零。
    const alloyR = await pool.query<{ alloy: string; kg: string; n: string }>(
      `with mp as (
         select cpdm, clcz from (
           select btrim(doc->>'cpdm') cpdm,
                  upper(coalesce(nullif(btrim(doc->>'clcz'),''),'未标牌号')) clcz,
                  row_number() over (partition by btrim(doc->>'cpdm') order by count(*) desc) rn
             from records_data
            where tenant_id=$1 and kind='legacy.full.khddnr'
              and coalesce(btrim(doc->>'cpdm'),'') <> ''
            group by 1,2) x where rn=1),
       st as (
         select btrim(doc->>'wlxh') wlxh,
                coalesce(nullif(doc->>'quantity','')::numeric,0) q
           from records_data
          where tenant_id=$1 and kind='legacy.full.wlGyStore')
       select coalesce(mp.clcz,'未标牌号') alloy,
              coalesce(sum(st.q),0)::text kg,
              count(*)::text n
         from st left join mp on mp.cpdm = st.wlxh
        group by 1 order by 2 desc`, [tenantId]);
    const byAlloy = alloyR.rows.map((r) => ({
      alloy: r.alloy,
      skuRows: Number(r.n),
      closingT: round2(Number(r.kg) / 1000),
      openingT: null as number | null,
      inputT: null as number | null,
      outputT: null as number | null,
      scrapT: null as number | null,
      yieldRate: null as number | null,
      diffT: null as number | null,
    }));

    const months = [...monthMap.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([month, v]) => ({
        month,
        inQty: v.inQty,
        outQty: v.outQty,
        inOrders: v.inOrders,
        outOrders: v.outOrders,
        netQty: round2(v.inQty - v.outQty),
      }));
    const netTotal = round2(inflow - outflow);

    const rows = [{
      id: 'TOTAL',
      item: '全部物料',
      opening, inflow, outflow, closing,
      balanced: Math.abs(opening + inflow - outflow - closing) < 0.01,
    }];
    return {
      items: rows, total: 1,
      summary: {
        rowCount: 1, unbalancedCount: 0,
        totalOpening: opening, totalInflow: inflow, totalOutflow: outflow, totalClosing: closing,
        netChange: netTotal,
        skuCount: Number(closeR.rows[0]?.n ?? 0),
        monthCount: months.length,
      },
      months,
      byAlloy,
      page: Math.max(1, num(query?.page, 1)), pageSize: 20,
      note: '期初由 期末-入+出 反推（现有数据没有期初快照）。入库按材料代码、结存按型材型号，两套编码无桥接键，'
        + '故只给全库与月度，不做"按物料"平衡表。'
        + 'byAlloy 只有「期末在制」一列有源（型材号→合金牌号取自订单明细 clcz）；'
        + '投入棒（领料按材料码，无合金牌号）、废料（wasteAlRk/wasteOut 只有表结构无数据）、'
        + '成品率（缺投入侧）均无源，故返回 null。',
    };
  });

  // ── 资源负荷（按工序完工工时）─────────────────────────
  routes.set('GET page/resource-load', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const r = await pool.query<{ gydm: string; hours: string; cnt: string }>(
      `select coalesce(doc->>'gydm','') gydm,
              coalesce(sum(nullif(doc->>'workHour','')::numeric),0)::text hours, count(*)::text cnt
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
        group by 1 order by 2 desc limit $2 offset $3`,
      [tenantId, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'gydm',''))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails'`, [tenantId]);
    const totalHours = r.rows.reduce((s, x) => s + Number(x.hours), 0);
    const maxHours = r.rows.length ? Math.max(...r.rows.map((x) => Number(x.hours))) : 0;
    return {
      items: r.rows.map((x) => ({
        id: x.gydm, resourceCode: x.gydm, resourceName: `工序 ${x.gydm}`,
        totalMinutes: Math.round(Number(x.hours) * 60),
        taskCount: Number(x.cnt),
        loadPercent: maxHours > 0 ? Math.round((Number(x.hours) / maxHours) * 100) : 0,
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      summary: {
        totalTasks: r.rows.reduce((s, x) => s + Number(x.cnt), 0),
        totalMinutes: Math.round(totalHours * 60),
        averageLoadPercent: r.rows.length ? Math.round((totalHours / r.rows.length / (maxHours || 1)) * 100) : 0,
        peakLoadPercent: 100,
      },
      note: '负荷 = 该工序累计工时 / 最高工序工时；现有数据没有产能上限，无法算真实负荷率',
    };
  });

  // ── 设备故障 ──────────────────────────────────────────
  routes.set('POST equipment/fault-draft', async (input) => {
    const b = bodyOf(input);
    const sbbh = need(str(b.sbbh) ?? str(b.equipmentId), 'sbbh');
    const faultCode = need(str(b.faultCode), 'faultCode');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx' and doc->>'sbbh'=$2`,
      [currentTenantId(), sbbh]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('DEVICE_NOT_FOUND', `设备 ${sbbh} 不存在`, 404);
    const store = storeOf();
    const key = `${sbbh}:${faultCode}`;
    const doc = {
      sbbh, faultCode,
      description: str(b.description) ?? '',
      urgency: str(b.urgency) ?? 'normal',
      status: 'draft',
      createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
    };
    await store.put(KIND_EQUIP_FAULT, key, doc);
    return { id: key, ...doc };
  });

  routes.set('GET equipment/fault-journey', async (input) => {
    const { query } = asPageInput(input);
    const sbbh = need(str(query?.sbbh) ?? str(query?.equipmentId), 'sbbh');
    const tenantId = currentTenantId();
    const eq = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx' and doc->>'sbbh'=$2 limit 1`,
      [tenantId, sbbh]);
    if (!eq.rowCount) throw pageFail('DEVICE_NOT_FOUND', `设备 ${sbbh} 不存在`, 404);
    const repairs = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where tenant_id=$1 and kind='equipmentRepair' and doc->>'sbbh'=$2
        order by updated_at desc limit 20`, [tenantId, sbbh]);
    const faults = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where tenant_id=$1 and kind=$2 and doc->>'sbbh'=$3`, [tenantId, KIND_EQUIP_FAULT, sbbh]);
    const nodes = [
      ...faults.rows.map((f) => ({
        id: f.key, stage: 'reported', title: `故障 ${String((f.doc as { faultCode?: string }).faultCode ?? '')}`,
        operator: String((f.doc as { createdBy?: string }).createdBy ?? ''),
        occurredAt: String((f.doc as { createdAt?: string }).createdAt ?? ''),
        remark: String((f.doc as { description?: string }).description ?? ''),
      })),
      ...repairs.rows.map((r) => ({
        id: r.key, stage: 'repair',
        title: `报修 ${String((r.doc as { faultDesc?: string }).faultDesc ?? '')}`,
        operator: String((r.doc as { reporter?: string }).reporter ?? ''),
        occurredAt: String((r.doc as { occurAt?: string }).occurAt ?? ''),
        remark: `状态 ${String((r.doc as { status?: string }).status ?? '')}`,
      })),
    ].sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)));
    return {
      equipmentId: sbbh,
      equipmentName: String(eq.rows[0].doc.sbmc ?? ''),
      faultCode: faults.rows[0] ? String((faults.rows[0].doc as { faultCode?: string }).faultCode ?? '') : '',
      status: nodes.length ? 'in_service' : 'normal',
      nodes,
      note: '现有数据没有设备维修表；节点来自本系统记录 equipmentFault（报故障）+ equipmentRepair（报修）',
    };
  });

  /**
   * 设备台账与部门分布（page/equipmentAvailability）
   *
   * 2026-12-04 核实后修正三处：
   *   ① 主键用错了：原实现按 `sbbh` 读，但 `pubsbxx.sbbh` 只有 83/100 有值，
   *      另 17 行的代码只在 `sbdm`（100/100 覆盖）。两个字段在同名设备上值相同，
   *      所以统一以 `sbdm` 为主键、`sbbh` 兜底。
   *   ② **设备表里混着 4 家外协厂**：1001 林骏 / 1002 龙翔铝型材 / 1003 凯捷新铝业 /
   *      JD01 俊德。这四行 `bmdm`（部门）为空，其余 96 行都有部门。所以"100 台设备"
   *      这个说法是错的，实际是 96 台设备 + 4 家外协厂。
   *   ③ `syzt`（使用状态）100 行全是 01，老库无码值字典，所以"停用"根本无法从状态判断；
   *      原实现把"有未完成报修"算成不可用，这是新实体 equipmentRepair 的数据，不是老库的。
   *
   * 真正的管理信息在别处：`bmdm` 部门（5 个）、`careDays` 保养周期（18 台有值，
   * 其中 9999/36500 天实为"不保养"）、`pubsbGy` 设备-工序关系（35 条 / 25 台 / 13 个工序）。
   */
  routes.set('GET page/equipmentAvailability', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    // all=全部 / equipment=有部门的设备 / vendor=无部门（外协厂）/ care-missing=未设保养周期
    // / care-abnormal=保养周期异常（>=9999 天）
    const view = ['equipment', 'vendor', 'care-missing', 'care-abnormal'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;

    const base = `
      with d as (
        select coalesce(nullif(doc->>'sbdm',''), coalesce(doc->>'sbbh','')) code,
               coalesce(doc->>'sbmc','') name,
               coalesce(doc->>'sbgg','') spec,
               coalesce(doc->>'bmdm','') dept_code,
               coalesce(nullif(doc->>'careDays','')::int,0) care_days,
               coalesce(doc->>'syzt','') status_raw,
               coalesce(doc->>'gmsj','') bought_at
          from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx'
      ), j as (
        select d.*, coalesce(b.doc->>'bmmc','') dept_name
          from d
          left join records_data b on b.tenant_id=$1 and b.kind='legacy.full.pubbmxx'
               and coalesce(b.doc->>'bmdm','') = d.dept_code
      ), g as (
        select coalesce(doc->>'sbdm','') code,
               count(*)::int cnt,
               string_agg(distinct coalesce(doc->>'gydm',''), ',') gys
          from records_data where tenant_id=$1 and kind='legacy.full.pubsbGy'
         group by 1
      )`;

    const where = `where ($2::text is null or j.code ilike $2::text or j.name ilike $2::text)
        and ( $3::text = 'all'
           or ($3::text = 'equipment'     and j.dept_code <> '')
           or ($3::text = 'vendor'        and j.dept_code = '')
           or ($3::text = 'care-missing'  and j.care_days = 0)
           or ($3::text = 'care-abnormal' and j.care_days >= 9999) )`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select j.*, coalesce(g.cnt,0) gy_cnt, coalesce(g.gys,'') gys
         from j left join g on g.code = j.code ${where}
        order by j.dept_code, j.code limit $4 offset $5`,
      [tenantId, kw, view, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ n: string }>(
      `${base} select count(*)::text n from j ${where}`, [tenantId, kw, view]);

    const sumR = await pool.query<{ n: string; dev: string; vendor: string; care_set: string; care_bad: string }>(
      `select count(*)::text n,
              count(*) filter (where coalesce(doc->>'bmdm','') <> '')::text dev,
              count(*) filter (where coalesce(doc->>'bmdm','') = '')::text vendor,
              count(*) filter (where coalesce(nullif(doc->>'careDays','')::int,0) > 0)::text care_set,
              count(*) filter (where coalesce(nullif(doc->>'careDays','')::int,0) >= 9999)::text care_bad
         from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx'`, [tenantId]);
    const sm = sumR.rows[0];

    const deptR = await pool.query<{ code: string; name: string; n: string }>(
      `select coalesce(p.doc->>'bmdm','') code, coalesce(b.doc->>'bmmc','') name, count(*)::text n
         from records_data p
         left join records_data b on b.tenant_id=$1 and b.kind='legacy.full.pubbmxx'
              and coalesce(b.doc->>'bmdm','') = coalesce(p.doc->>'bmdm','')
        where p.tenant_id=$1 and p.kind='legacy.full.pubsbxx' and coalesce(p.doc->>'bmdm','') <> ''
        group by 1,2 order by count(*) desc`, [tenantId]);

    const gyR = await pool.query<{ n: string; devs: string; gys: string }>(
      `select count(*)::text n,
              count(distinct coalesce(doc->>'sbdm',''))::text devs,
              count(distinct coalesce(doc->>'gydm',''))::text gys
         from records_data where tenant_id=$1 and kind='legacy.full.pubsbGy'`, [tenantId]);

    const badR = await pool.query<{ code: string; name: string; care: string }>(
      `select coalesce(doc->>'sbdm','') code, coalesce(doc->>'sbmc','') name,
              coalesce(doc->>'careDays','') care
         from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx'
          and coalesce(nullif(doc->>'careDays','')::int,0) >= 9999
        order by 1`, [tenantId]);

    const careSet = Number(sm?.care_set ?? 0);
    const vendors = Number(sm?.vendor ?? 0);

    return {
      items: rows.rows.map((r) => ({
        id: r.code,
        equipmentCode: r.code,
        equipmentName: r.name,
        spec: r.spec,
        deptCode: r.dept_code,
        deptName: r.dept_name,
        isVendor: r.dept_code === '',
        careDays: Number(r.care_days ?? 0),
        careStatus:
          Number(r.care_days ?? 0) >= 9999 ? 'abnormal'
            : Number(r.care_days ?? 0) > 0 ? 'set'
              : 'missing',
        processCount: Number(r.gy_cnt ?? 0),
        processes: String(r.gys ?? '') ? String(r.gys).split(',').filter(Boolean) : [],
        statusRaw: r.status_raw,
        boughtAt: (r.bought_at ?? '').slice(0, 10),
      })),
      total: Number(totalR.rows[0]?.n ?? 0), page, pageSize,
      summary: {
        rows: Number(sm?.n ?? 0),
        equipment: Number(sm?.dev ?? 0),
        vendors,
        careSet,
        careMissing: Number(sm?.n ?? 0) - careSet,
        careAbnormal: Number(sm?.care_bad ?? 0),
        processLinks: Number(gyR.rows[0]?.n ?? 0),
        processLinkedDevices: Number(gyR.rows[0]?.devs ?? 0),
        processCount: Number(gyR.rows[0]?.gys ?? 0),
      },
      deptStats: deptR.rows.map((x) => ({ code: x.code, name: x.name || x.code, count: Number(x.n) })),
      careAbnormalItems: badR.rows.map((x) => ({ code: x.code, name: x.name, careDays: Number(x.care) })),
      filters: { view, keyword: keyword || null },
      note: 'pubsbxx 100 行 = 96 台设备 + 4 家外协厂（1001 林骏 / 1002 龙翔铝型材 / '
        + '1003 凯捷新铝业 / JD01 俊德，这四行无部门）。'
        + 'syzt 100 行全是 01、现有数据没有码值字典，故不做"停用"判断。'
        + 'careDays >= 9999 天（27 年 / 100 年）实为"不保养"的写法。'
        + '设备本身不带工序（gydm 0/100），工序关系在 pubsbGy（35 条 / 25 台 / 13 个工序）。',
    };
  });

  // ── 实绩观测（actual-observation）──────────────────────
  routes.set('GET actual-observation', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const r = await pool.query<{ pmno: string; gydm: string; kg: string; pcs: string; cnt: string; last: string }>(
      `select coalesce(doc->>'pmno','') pmno, coalesce(doc->>'gydm','') gydm,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text pcs,
              count(*)::text cnt, max(coalesce(doc->>'finishDate','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and coalesce(doc->>'pmno','') <> ''
        group by 1,2 order by 6 desc limit $2 offset $3`,
      [tenantId, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `select count(*)::text c from (select 1 from records_data where tenant_id=$1
         and kind='legacy.full.produceFinishDetails' and coalesce(doc->>'pmno','') <> ''
        group by coalesce(doc->>'pmno',''), coalesce(doc->>'gydm','')) t`, [tenantId]);
    return {
      items: r.rows.map((x) => ({
        id: `${x.pmno}:${x.gydm}`,
        productCode: x.pmno, processCode: x.gydm,
        observedKg: round2(Number(x.kg)), observedPcs: Number(x.pcs),
        recordCount: Number(x.cnt), observedAt: x.last,
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      source: 'legacy.full.produceFinishDetails',
    };
  });

  // ── 缺料评审（需求 vs 结存）────────────────────────────
  routes.set('GET production/shortage-review', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    // 需求：已批但未买的物料需求；库存：wlGyStore 结存（按型材号，与需求物料码不同体系 → 用 clrkdnr 入库-出库近似）
    // 同一物料码可能多行需求，聚合数量，但规格/牌号/最早需求日期/关联订单要一起带出来，
    // 否则页面只有「050831 缺 120」这种编号，看不出缺的是什么东西
    const demand = await pool.query<{
      cldm: string; qty: string; spec: string; grade: string; need_date: string; bind_order: string; lines: string;
    }>(
      `select coalesce(doc->>'cldm','') cldm,
              coalesce(sum(nullif(doc->>'auditQuantity','')::numeric),0)::text qty,
              max(coalesce(doc->>'wlgg','')) spec,
              max(coalesce(doc->>'ph','')) grade,
              min(nullif(left(coalesce(doc->>'needDate',''),10),'')) need_date,
              max(coalesce(doc->>'bindWfddbh','')) bind_order,
              count(*)::text lines
         from records_data where tenant_id=$1 and kind='legacy.full.materialNeedDetails'
          and coalesce(doc->>'iState','')='05' and coalesce(doc->>'hasBuyFlag','') <> '1'
        group by 1`, [tenantId]);
    const stockIn = await pool.query<{ cldm: string; qty: string }>(
      `select coalesce(doc->>'cldm','') cldm, coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.clrkdnr' group by 1`, [tenantId]);
    const stockOut = await pool.query<{ cldm: string; qty: string }>(
      `select coalesce(doc->>'cldm','') cldm, coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty
         from records_data where tenant_id=$1 and kind='legacy.full.clckdnr' group by 1`, [tenantId]);
    const inMap = new Map(stockIn.rows.map((x) => [x.cldm, Number(x.qty)]));
    const outMap = new Map(stockOut.rows.map((x) => [x.cldm, Number(x.qty)]));
    // 2026-12-05：名称/规格按编码查两套主数据（材料 pubclxx / 型材 wlmz）；
    // 需求明细自带 wlgg/ph 的（型材类，约 8%~10% 行）优先，缺了才用主数据补
    const infoMap = await materialInfoMap(pool);
    const store = storeOf();
    const acks = await store.list<Record<string, unknown>>(KIND_SHORTAGE_ACK, { limit: 5000 });
    const ackSet = new Set(acks.map((a) => a.key));
    const items = demand.rows.map((x) => {
      const available = round2((inMap.get(x.cldm) ?? 0) - (outMap.get(x.cldm) ?? 0));
      const required = round2(Number(x.qty));
      const shortage = round2(Math.max(0, required - available));
      return {
        id: x.cldm,
        workOrderNo: x.bind_order ?? '',
        lineCode: '',
        materialCode: x.cldm,
        // 查不到就留空（页面显示来源缺失），不拿编码充名字
        materialName: infoMap.get(x.cldm)?.name ?? '',
        spec: x.spec || infoMap.get(x.cldm)?.spec || '',
        grade: x.grade || infoMap.get(x.cldm)?.grade || '',
        requiredAt: x.need_date ?? '',
        demandLineCount: Number(x.lines ?? 0),
        requiredQty: required,
        availableQty: available,
        shortageQty: shortage,
        status: ackSet.has(x.cldm) ? 'acked' : shortage > 0 ? 'open' : 'closed',
      };
    }).filter((x) => x.shortageQty > 0 || ackSet.has(x.id));

    // 「已批未买」标记没跟上：同一物料能堆出 87 行跨年需求（010010001 最早 2024-12），
    // 直接汇总会得到 240 万这种不可执行的天量。默认只看窗口期内的需求（今天 -30 天起，
    // 含未来），要看全量给 includeHistory=1。
    const includeHistory = str(query?.includeHistory) === '1';
    const windowDays = Math.max(1, num(query?.window, 30));
    const cutoff = new Date(Date.now() - windowDays * 86400000).toISOString().slice(0, 10);
    const inWindow = (x: { requiredAt: string }) =>
      includeHistory || x.requiredAt === '' || x.requiredAt >= cutoff;
    const windowed = items.filter(inWindow);

    const start = (page - 1) * pageSize;
    const openCount = windowed.filter((x) => x.status === 'open').length;
    return {
      items: windowed.slice(start, start + pageSize), total: windowed.length, page, pageSize,
      summary: {
        total: windowed.length, openCount,
        ackedCount: windowed.filter((x) => x.status === 'acked').length,
        closedCount: windowed.filter((x) => x.status === 'closed').length,
        totalShortageQty: round2(windowed.reduce((s, x) => s + x.shortageQty, 0)),
        allTimeTotal: items.length,
        cutoff,
      },
      note: includeHistory
        ? '含历史需求（含已批未买的陈旧行）；可用量 = 入库(clrkdnr) - 出库(clckdnr)'
        : `只看需求日期 ≥ ${cutoff} 的物料（含无日期）；同一物料的历史累加需求可用 includeHistory=1 查看；可用量 = 入库(clrkdnr) - 出库(clckdnr)`,
    };
  });

  routes.set('POST production/shortage-review/{}/ack', async (input) => {
    const materialCode = need(paramsOf(input)['0'], 'materialCode');
    const b = bodyOf(input);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_SHORTAGE_ACK, materialCode);
    if (existing) return { id: materialCode, ...existing.doc, replayed: true };
    const doc = {
      materialCode, status: 'acked',
      note: str(b.note) ?? '',
      ackedAt: new Date().toISOString(), ackedBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_SHORTAGE_ACK, materialCode, doc);
    return { id: materialCode, ...doc, replayed: false };
  });

  // ── 工单汇总 / 班次进度 / 备产 / 未启动需求 ─────────────
  routes.set('GET page/workOrderSummary', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(2000, num(query?.pageSize, 20)); // 全库 1,462 张，页面一次取完才能算全库合计
    const keyword = String(query?.keyword ?? '').trim();
    // 2026-12-09 扩字段（第三版）：
    //   产品名 ← khddnr.cpdm→khcpmc（625 个型材码 563 个有，90%）
    //   车间名 ← pubbmxx.bmdm→bmmc（报工行 6 个部门码 6 个有，100%）
    //   工序名 ← temp_pmPricePass.gydm→gymc（71 个工序码 34 个有，48%；其余显示码）
    //   订单/客户/交期仍无源：报工行 wfddbh、ddhc 307,199 行全为空
    const kwSql = keyword ? ` where (dj ilike $2 or coalesce(name,'') ilike $2 or coalesce(dept_name,'') ilike $2) ` : ' ';
    const kwArgs = keyword ? [`%${keyword}%`] : [];
    const limIdx = kwArgs.length + 2;
    const offIdx = kwArgs.length + 3;
    const r = await pool.query<{
      dj: string; kg: string; qty: string; cnt: string; ops: string; depts: string;
      qa: string; dept: string; dept_name: string | null; wl: string; name: string | null;
      proc_names: string | null; proc_missing: string;
    }>(
      `with nm as (
         select doc->>'cpdm' as code, min(doc->>'khcpmc') as name
           from records_data
          where kind = 'legacy.full.khddnr' and coalesce(doc->>'khcpmc','') <> ''
          group by 1
       ), bm as (
         select doc->>'bmdm' as code, min(doc->>'bmmc') as name
           from records_data
          where kind = 'legacy.full.pubbmxx' and coalesce(doc->>'bmmc','') <> ''
          group by 1
       ), gy as (
         select doc->>'gydm' as code, min(doc->>'gymc') as name
           from records_data
          where kind = 'legacy.full.temp_pmPricePass' and coalesce(doc->>'gymc','') <> ''
          group by 1
       ), agg as (
         select coalesce(doc->>'sourceDjbh','') as dj,
                coalesce(sum(nullif(doc->>'weight','')::numeric),0) as kg,
                coalesce(sum(nullif(doc->>'quantity','')::numeric),0) as qty,
                count(*)::int as cnt,
                count(distinct doc->>'gydm')::int as ops,
                count(distinct doc->>'cataOutputBmdm')::int as depts,
                min(doc->>'qaState') as qa,
                min(doc->>'cataOutputBmdm') as dept,
                min(doc->>'wldm') as wl,
                array_agg(distinct doc->>'gydm') as gys
           from records_data
          where tenant_id = $1 and kind = 'legacy.full.produceFinishDetails'
            and coalesce(doc->>'sourceDjbh','') <> ''
          group by 1
       ), joined as (
         select agg.*, nm.name, bm.name as dept_name,
                (select string_agg(coalesce(gy.name, g.code), '、' order by coalesce(gy.name, g.code))
                   from unnest(agg.gys) as g(code) left join gy on gy.code = g.code) as proc_names,
                (select count(*)::int from unnest(agg.gys) as g(code) left join gy on gy.code = g.code where gy.name is null) as proc_missing
           from agg
           left join nm on nm.code = agg.wl
           left join bm on bm.code = agg.dept
       )
       select * from joined
         ${kwSql}
        order by kg desc, dj asc
        limit $${limIdx} offset $${offIdx}`,
      [tenantId, ...kwArgs, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `with nm as (
         select doc->>'cpdm' as code, min(doc->>'khcpmc') as name
           from records_data where kind = 'legacy.full.khddnr' and coalesce(doc->>'khcpmc','') <> '' group by 1
       ), bm as (
         select doc->>'bmdm' as code, min(doc->>'bmmc') as name
           from records_data where kind = 'legacy.full.pubbmxx' and coalesce(doc->>'bmmc','') <> '' group by 1
       ), agg as (
         select coalesce(doc->>'sourceDjbh','') as dj, min(doc->>'wldm') as wl, min(doc->>'cataOutputBmdm') as dept
           from records_data where tenant_id = $1 and kind = 'legacy.full.produceFinishDetails'
            and coalesce(doc->>'sourceDjbh','') <> '' group by 1
       ), joined as (
         select agg.dj, nm.name, bm.name as dept_name from agg
           left join nm on nm.code = agg.wl left join bm on bm.code = agg.dept
       )
       select count(*)::text c from joined ${kwSql}`,
      [tenantId, ...kwArgs]);
    const QA: Record<string, string> = { '0': '质检码 0', '1': '质检码 1', '2': '质检码 2' };
    return {
      items: r.rows.map((x) => ({
        id: x.dj, workOrderNo: x.dj,
        outputKg: round2(Number(x.kg)),
        quantity: round2(Number(x.qty)),
        recordCount: Number(x.cnt),
        processCount: Number(x.ops),
        processNames: x.proc_names || null,
        processMissing: Number(x.proc_missing ?? 0),
        deptCount: Number(x.depts),
        deptCode: x.dept || null,
        deptName: x.dept_name || null,
        productCode: x.wl || null,
        productName: x.name || null,
        qaCode: x.qa,
        qaLabel: QA[String(x.qa)] || (x.qa == null ? null : `质检码 ${x.qa}`),
      })),
      total: Number(totalR.rows[0]?.c ?? 0),
      page, pageSize,
      note: '产出=报工重量合计（kg），支数=quantity 合计；产品名取 khddnr.cpdm→khcpmc（90%）、车间名取 pubbmxx.bmdm→bmmc（100%）、'
        + '工序名取 temp_pmPricePass.gydm→gymc（71 个工序码命中 34 个，其余显示码）。'
        + '订单号/客户/交期无源：报工行 wfddbh、ddhc 两列 307,199 行全为空。',
      dictionaries: {
        dept: Object.fromEntries(r.rows.filter((x) => x.dept && x.dept_name).map((x) => [x.dept as string, x.dept_name as string])),
      },
    };
  });

  routes.set('GET page/shiftTaskProgress', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<{ work_day: string; vouchers: string; hours: string }>(
      `select left(coalesce(doc->>'startTime',''),10) as work_day,
              count(distinct coalesce(doc->>'flowVouId',''))::text vouchers,
              coalesce(sum(nullif(doc->>'workHour','')::numeric),0)::text hours
         from records_data where tenant_id=$1 and kind='legacy.full.produceWorkers'
        group by 1 order by 1 desc limit 14`, [tenantId]);
    return {
      items: r.rows.map((x) => ({
        id: x.work_day, shiftDate: x.work_day,
        voucherCount: Number(x.vouchers), totalHours: round2(Number(x.hours)),
        progress: 100,
      })),
      total: r.rows.length,
      page: Math.max(1, num(query?.page, 1)), pageSize: 14,
      note: '现有数据班次只有日期粒度（startTime），无班次号；progress 恒 100（历史已完成）',
    };
  });

  // 备产 = 有订货量但完工为 0 的订单。实测 11,097 单里 11,043 单交期已过（历史遗留未完工），
  // 只有 53 单交期在未来——把逾期单混进「待开工」会让排产看错，所以按 scope 分开：
  //   upcoming（默认）交期 ≥ 今天    overdue 交期 < 今天    all 全部
  routes.set('GET page/task-preparation', async (input) => {
    const { query } = asPageInput(input);
    // 单项核对模式（2026-12-10 加）：`?orderNo=2026110604`
    // 页面「生产任务准备情况」问的是**这一单**的资料/设备/人员是否备齐，
    // 而列表模式只给「哪些单还没开工」。这里按单号返回三项真实计数：
    //   资料 = 订单明细行数 + 已排产工艺行数（工艺 0 道 = 还没排产，正是「待备产」的原因）
    //   设备 = pubsbxx 在用台数 / 总台数
    //   人员 = employee 在职人数
    const orderNo = (str(query?.orderNo) ?? '').trim();
    if (orderNo) {
      const tn = currentTenantId();
      const one = await pool.query<{ lines: string; qty: string; due: string }>(
        `select count(*)::text lines,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text qty,
                max(coalesce(doc->>'jhsj','')) due
           from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
            and btrim(coalesce(doc->>'wfddbh',''))=$2`, [tn, orderNo]);
      const gy = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data
          where tenant_id=$1 and kind='legacy.full.khddcpzpgxb'
            and btrim(coalesce(doc->>'wfddbh',''))=$2`, [tn, orderNo]);
      const eq = await pool.query<{ eq_on: string; eq_all: string }>(
        `select count(*) filter (where coalesce(doc->>'syzt','')<>'0')::text eq_on,
                count(*)::text eq_all
           from records_data where tenant_id=$1 and kind='legacy.full.pubsbxx'`, [tn]);
      const st = await pool.query<{ c: string }>(
        `select count(*)::text c from public.employee where tenant_id=$1 and status='active'`, [tn]);
      const lines = Number(one.rows[0]?.lines ?? 0);
      const routeSteps = Number(gy.rows[0]?.c ?? 0);
      return {
        orderNo,
        orderLines: lines,
        plannedQty: round2(Number(one.rows[0]?.qty ?? 0)),
        dueOn: left_date(String(one.rows[0]?.due ?? '')),
        routeSteps,
        docReady: lines > 0 && routeSteps > 0,
        equipOn: Number(eq.rows[0]?.eq_on ?? 0),
        equipAll: Number(eq.rows[0]?.eq_all ?? 0),
        staffActive: Number(st.rows[0]?.c ?? 0),
        note: '资料齐 = 订单明细有行**且**已排产工艺有行；工艺 0 道说明还没排产，这正是本单「待备产」的原因。'
          + '设备/人员是全局真实计数（pubsbxx 在用台数、employee 在职人数），不是这一单的专属占用。',
      };
    }
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const scope = str(query?.scope) === 'overdue' || str(query?.scope) === 'all' ? str(query?.scope) : 'upcoming';
    const today = new Date().toISOString().slice(0, 10);
    const scopeSql =
      scope === 'overdue'
        ? `and left(due,10) < '${today}' and left(due,4) >= '2000'`
        : scope === 'upcoming'
          ? `and (left(due,10) >= '${today}' or due = '')`
          : '';
    const r = await pool.query<{ wfddbh: string; qty: string; done: string; due: string }>(
      `with d as (
         select btrim(coalesce(doc->>'wfddbh','')) wfddbh,
                coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)::text qty,
                coalesce(sum(nullif(doc->>'finishsl','')::numeric),0)::text done,
                max(coalesce(doc->>'jhsj','')) due
           from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
          group by 1
         having coalesce(sum(nullif(doc->>'finishsl','')::numeric),0) = 0
            and coalesce(sum(nullif(doc->>'dhsl','')::numeric),0) > 0
       )
       select * from d where wfddbh <> '' ${scopeSql}
        order by case when left(due,4) < '2000' or due = '' then 1 else 0 end,
                 left(due,10) ${scope === 'overdue' ? 'desc' : 'asc'}
        limit $2 offset $3`, [tenantId, pageSize, (page - 1) * pageSize]);
    const counts = await pool.query<{ c: string; upcoming: string; overdue: string; bad_date: string }>(
      `select count(*)::text c,
              count(*) filter (where left(due,10) >= $2 or due = '')::text upcoming,
              count(*) filter (where left(due,10) < $2 and left(due,4) >= '2000')::text overdue,
              count(*) filter (where left(due,4) < '2000')::text bad_date
         from (select 1, max(coalesce(doc->>'jhsj','')) due
                 from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
                group by btrim(coalesce(doc->>'wfddbh',''))
               having coalesce(sum(nullif(doc->>'finishsl','')::numeric),0)=0
                  and coalesce(sum(nullif(doc->>'dhsl','')::numeric),0)>0) t`, [tenantId, today]);
    const c = counts.rows[0];
    return {
      items: r.rows.filter((x) => x.wfddbh).map((x) => ({
        id: x.wfddbh, orderNo: x.wfddbh,
        plannedQty: round2(Number(x.qty)), finishedQty: 0,
        // 老库存在 1900-01-01 这种占位交期，按「未填」返回，不当作真实交期
        dueOn: left_date(x.due),
        overdue: /^\d{4}-\d{2}-\d{2}/.test(left_date(x.due)) && left_date(x.due) < today,
      })),
      total: scope === 'overdue' ? Number(c?.overdue ?? 0) : scope === 'upcoming' ? Number(c?.upcoming ?? 0) : Number(c?.c ?? 0),
      page, pageSize,
      summary: {
        all: Number(c?.c ?? 0),
        upcoming: Number(c?.upcoming ?? 0),
        overdue: Number(c?.overdue ?? 0),
        badDate: Number(c?.bad_date ?? 0),
      },
      scope, today,
      note: '备产 = 有订货量但完工为 0（finishsl 全 0）；交期 < 今天的是历史遗留未完工单，已单独归堆',
    };
  });

  // 未启动需求 = 未批物料需求明细（iState=01，实测 25 行 / 11 个申请单号）。
  // 页面要的是「哪个型材、多少棒、什么规格」，按单号聚合会把 25 行压成 11 行、
  // 把型材/棒量信息全丢掉，所以这里返回明细行。
  routes.set('GET page/unstartedDemand', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.materialNeedDetails'
          and coalesce(doc->>'iState','')='01'
        order by coalesce(doc->>'needDate','') asc, key asc
        limit $2 offset $3`, [tenantId, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.materialNeedDetails' and coalesce(doc->>'iState','')='01'`,
      [tenantId]);
    // 物料单重（code_kind='item'）：型材吨 = 支数 × 单重 ÷ 1000 需要它。
    // 表当前 0 行 → 返回 null，页面显示 —，不估算、不拿规格尺寸硬算。
    const iwRows = await pool.query<{ code: string; kg: string }>(
      `select distinct on (product_code) product_code code, unit_weight_kg::text kg
         from product_unit_weight
        where tenant_id=$1 and code_kind='item' and status='active' and effective_from <= current_date
        order by product_code, effective_from desc`, [tenantId]);
    const iwMap = new Map(iwRows.rows.map((x) => [x.code, Number(x.kg)]));
    return {
      items: r.rows.map((x) => {
        const d = x.doc;
        const cldm = String(d.cldm ?? '');
        const unitKg = iwMap.get(cldm) ?? null;
        const bars = n(d.rolCount);
        // 型材吨：支数与单重都有效才算；否则 null（页面显示 —）
        const ton = unitKg !== null && bars > 0 ? Math.round(bars * unitKg / 1000 * 1000) / 1000 : null;
        return {
          id: x.key,
          demandNo: String(d.sqdh ?? ''),
          materialCode: String(d.cldm ?? ''),
          spec: String(d.wlgg ?? ''),
          grade: String(d.ph ?? ''),
          category: String(d.cllbdm ?? ''),
          barCount: bars,
          unitWeightKg: unitKg,
          formTon: ton,
          standardRate: null as number | null,   // 物料需求行没有产品关联，取不到产品标准成品率
          foldedBars: null as number | null,     // 折棒量 = 型材吨 ÷ 成品率，依赖上两项，无源
          needQty: round2(n(d.needQuantity)),
          needDate: String(d.needDate ?? '').slice(0, 10),
          reason: String(d.needReason ?? d.needBusiReason ?? ''),
          boundOrderNo: String(d.bindWfddbh ?? ''),
          status: 'not_started',
        };
      }),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      note: '未启动 = 物料需求 iState=01（未批）；返回明细行（申请单号+物料+规格+棒数+需求量）',
    };
  });

  // ── 操作日志（czrz 19,124 行）─────────────────────────
  routes.set('GET page/operationLog', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    // 2026-12-05 修：czrz 的真实列名是 czlx(操作类型)/xname(操作人)/xdatetime(时间)/cs1~cs5(变更前后)，
    // 原实现按 czr / cztype / memo / czsj 取，四个字段全取不到 —— 页面 19,124 行全是「来源缺失」，
    // 而且 orderBy 用的 czsj 同样不存在，等于按 key 排序（czrz.csv#1、#10、#100…），不是按时间。
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'czrz',
      filters: [{ field: 'partname', value: str(query?.module) }],
      allowedFields: ['partname', 'czlx', 'xname', 'xdatetime'] as const,
      keyword: { fields: ['partname', 'xname', 'czlx', 'cs1', 'cs2'], value: str(query?.keyword) },
      // 老系统的 xdatetime 是不补零的文本（9:57:11 / 16:06:51），按字符串排会把 9 点排到 16 点前面，
      // 所以这里用写死的表达式转成 timestamptz 再排；格式不符的行排到最后，不因个别脏数据整页失败。
      orderBySql:
        "case when doc->>'xdatetime' ~ '^\\d{4}-\\d{2}-\\d{2} \\d{1,2}:\\d{2}:\\d{2}' " +
        "then to_timestamp(doc->>'xdatetime', 'YYYY-MM-DD HH24:MI:SS') end desc nulls last, key asc",
      page, pageSize,
    });
    const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());
    // czlx 值域实测：upe 5561 / 增加 4347 / 编辑 4273 / 修改 2718 / 删除 1067 / 新增 919 / add 233 / 更新 6。
    // 中文的照原样，只把两个英文码翻掉——不把 upe 这种码摆给看日志的人。
    const ACTION_LABEL: Record<string, string> = { upe: '更新', add: '新增' };
    return {
      items: r.items.map((x) => ({
        id: String(x._key ?? ''),
        operator: text(x.xname),
        action: ACTION_LABEL[text(x.czlx).toLowerCase()] ?? text(x.czlx),
        target: text(x.partname),
        // 老系统把「改前 / 改后」放在 cs1~cs3 三个自由列里，拼起来看
        detail: [text(x.cs1), text(x.cs2), text(x.cs3)].filter(Boolean).join(' / '),
        ip: '', // 现有系统没有 IP 列，如实留空（页面显示「来源缺失」）
        createdAt: text(x.xdatetime),
      })),
      total: r.total, page, pageSize,
      note: 'czrz 19,124 行；xname=操作人、czlx=操作类型、xdatetime=时间、cs1~cs3=变更前后；现有系统无 IP、partname 值域里没有「客户订单」',
    };
  });

  // ── 报表预览（按真实计数生成）─────────────────────────
  routes.set('GET page/reportPreview', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const reportId = str(query?.reportId) ?? 'default';
    const defs: Record<string, Array<[string, string]>> = {
      default: [['legacy.full.khddml', '订单'], ['legacy.full.cljhcgdml', '采购单'], ['legacy.full.produceFinishDetails', '完工明细']],
      purchase: [['legacy.full.cljhcgdml', '采购单'], ['legacy.full.cljhcgdnr', '采购行']],
      production: [['legacy.full.produceFinishDetails', '完工明细'], ['legacy.full.mjsyjl', '模具使用']],
    };
    const tableDefs = defs[reportId] ?? defs.default;
    const rows: Array<Record<string, unknown>> = [];
    for (const [kind, name] of tableDefs) {
      const r = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id=$1 and kind=$2`, [tenantId, kind]);
      rows.push({ id: kind, name, value: Number(r.rows[0]?.c ?? 0), unit: '行', updatedAt: '' });
    }
    return {
      reportId,
      title: `报表 ${reportId}`,
      generatedAt: new Date().toISOString(),
      rows,
      items: rows,
      total: rows.length,
      page: Math.max(1, num(query?.page, 1)), pageSize: 20,
    };
  });

  /**
   * 报表字段清单（reportColumnsDraft）
   *
   * 能力边界（2026-12-04 核实）：只有 GET，没有 POST/PUT —— 老库没有"报表列配置"实体，
   * 也没有对应写通道。所以本页不是"配置列"，而是"看清有哪些列、每列是什么"：
   * 字段名 + 中文含义（从列语义字典抽）+ 第一行样例值。
   *
   * 三张表按 reportId 切换：default=订单 khddml / purchase=采购 cljhcgdml / production=报工 produceFinishDetails。
   * 字典里个别条目写的是备注而不是含义（如 dhzjs「主表该列降级为汇总视图口径」），
   * 这类 label 留空，由页面退回显示字段名并单列说明，不硬编一个错的含义。
   */
  routes.set('GET page/reportColumnsDraft', async (input) => {
    const { query } = asPageInput(input);
    const reportId = str(query?.reportId) ?? 'default';
    const store = storeOf();
    const key = `COLS-${reportId}`;
    const cur = await store.get<Record<string, unknown>>('reportColumnsDraft', key);
    const TABLES: Record<string, string> = { default: 'khddml', purchase: 'cljhcgdml', production: 'produceFinishDetails' };
    const table = TABLES[reportId] ?? 'khddml';
    const labels = RECORD_COLUMN_LABELS[table] ?? {};
    const r = await readLegacyPage<Record<string, unknown>>(pool, { table, page: 1, pageSize: 1 });
    const sample = r.items[0] ?? {};
    const columns = Object.keys(sample).filter((c) => c !== '_key');
    return {
      reportId,
      table,
      items: columns.map((c, i) => {
        const sem = labels[c];
        const raw = sample[c];
        const sampleText = raw === null || raw === undefined || raw === '' ? '' : String(raw).slice(0, 40);
        return {
          id: c,
          column: c,
          order: i + 1,
          visible: true,
          label: sem?.label || '',
          desc: sem?.desc || '',
          sample: sampleText,
        };
      }),
      total: columns.length,
      draft: cur ? cur.doc : null,
      source: `legacy.full.${table}`,
      note: '只读：服务端没有列配置的写通道。label 为空表示字典里该条只写了备注，请看 desc。',
    };
  });

  // ── 规则对比（同 key 的多版本规则）─────────────────────
  routes.set('GET page/ruleComparison', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const ruleKey = str(query?.ruleKey);
    const where = ['tenant_id=$1', "kind='ruleDraft'"];
    const args: unknown[] = [tenantId];
    if (ruleKey) { args.push(ruleKey); where.push(`doc->>'ruleKey'=$${args.length}`); }
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${where.join(' and ')} order by updated_at desc limit 200`, args);
    const byKey = new Map<string, Array<{ id: string; version: unknown; status: unknown; expression: unknown }>>();
    for (const row of r.rows) {
      const k = String(row.doc.ruleKey ?? '');
      const arr = byKey.get(k) ?? [];
      arr.push({ id: row.key, version: row.doc.version, status: row.doc.status, expression: row.doc.expression });
      byKey.set(k, arr);
    }
    return {
      items: [...byKey.entries()].map(([k, versions]) => ({
        id: k, ruleKey: k, versionCount: versions.length, versions,
        different: new Set(versions.map((v) => String(v.expression))).size > 1,
      })),
      total: byKey.size,
      note: 'ruleDraft 表当前为空时返回空集；对比对象是同 ruleKey 的多个版本',
      page: 1, pageSize: 200,
    };
  });

  // ── 会计期间台账（原「期间重开申请」）──────────────────
  /**
   * 会计期间台账（periodReopen）
   *
   * 2026-12-04 核实，原实现有两处硬错：
   *   ① 数据源用错了：它拿 `clpdbnr` 按 kjqj 分月，把每月行数当成"已结账期间"，
   *      并且**硬编码 `closed: true`**。但 `clpdbnr` 是**材料盘点单明细**
   *      （stock_count_line：批号/材料/核算数量/实际库存/本月购入耗用额），跟结账无关。
   *   ② 注释写"重开申请写新实体 periodReopenRequest"，但服务端**没有任何写路由**，
   *      页面上的"申请重开"从来没有落过库。
   *
   * 真实的会计期间主数据是 `kjqj` 表：84 个期间 202101–202712，带 ksrq/jsrq/jz。
   * 而 `jz`（结账标志）**84 个期间全是 0 —— 一次都没结过账**。
   * 所以「反结账」在这套数据里没有对象；本页改定为「期间台账 + 覆盖缺口」：
   * 每期对照「盘点明细行数」与「入库单数」，让"哪些月有业务没盘点"直接可见。
   */
  routes.set('GET page/periodReopen', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const year = str(query?.year)?.trim() ?? '';
    // all=全部 / closed=已结账 / with-count=有盘点 / with-receipt=有入库 / empty=无盘点无入库
    const view = ['closed', 'with-count', 'with-receipt', 'empty'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();

    // 盘点明细：clpdbnr 按 kjqj 归集（行数/数量/金额）
    const counts = await pool.query<{ qj: string; lines: string; qty: string; amt: string; zero_qty: string; zero_price: string }>(
      `select coalesce(doc->>'kjqj','') qj,
              count(*)::text lines,
              coalesce(sum(coalesce(nullif(doc->>'hssl','')::numeric,0)),0)::text qty,
              coalesce(sum(coalesce(nullif(doc->>'price','')::numeric,0)
                         * coalesce(nullif(doc->>'hssl','')::numeric,0)),0)::text amt,
              count(*) filter (where coalesce(nullif(doc->>'hssl','')::numeric,0)=0)::text zero_qty,
              count(*) filter (where coalesce(nullif(doc->>'price','')::numeric,0)=0)::text zero_price
         from records_data where tenant_id=$1 and kind='legacy.full.clpdbnr'
          and coalesce(doc->>'kjqj','') <> '' group by 1`, [tenantId]);
    const countMap = new Map(counts.rows.map((x) => [x.qj, x]));

    // 入库单：clrkdml.rksj 的月份（2024-09 → 202409），与期间编码对齐
    const receipts = await pool.query<{ qj: string; orders: string; qty: string; amt: string }>(
      `select replace(left(coalesce(doc->>'rksj',''),7),'-','') qj,
              count(*)::text orders,
              coalesce(sum(coalesce(nullif(doc->>'je','')::numeric,0)),0)::text amt,
              '0' qty
         from records_data where tenant_id=$1 and kind='legacy.full.clrkdml'
          and coalesce(doc->>'rksj','') <> '' group by 1`, [tenantId]);
    const receiptMap = new Map(receipts.rows.map((x) => [x.qj, x]));

    const periodR = await pool.query<{ doc: Record<string, string> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.kjqj'
        ${year ? "and left(coalesce(doc->>'qj',''),4)=$2" : ''}
        order by doc->>'qj' desc`,
      year ? [tenantId, year] : [tenantId]);

    const all = periodR.rows.map((r) => {
      const qj = String(r.doc.qj ?? '');
      const c = countMap.get(qj);
      const rc = receiptMap.get(qj);
      const lines = Number(c?.lines ?? 0);
      const orders = Number(rc?.orders ?? 0);
      return {
        id: qj,
        period: qj,
        periodLabel: qj.length === 6 ? `${qj.slice(0, 4)}-${qj.slice(4)}` : qj,
        year: qj.slice(0, 4),
        startDate: String(r.doc.ksrq ?? '').slice(0, 10),
        endDate: String(r.doc.jsrq ?? '').slice(0, 10),
        closed: String(r.doc.jz ?? '0') === '1',
        closedRaw: String(r.doc.jz ?? ''),
        countLines: lines,
        countQty: round2(Number(c?.qty ?? 0)),
        countAmount: round2(Number(c?.amt ?? 0)),
        countZeroQtyLines: Number(c?.zero_qty ?? 0),
        countZeroPriceLines: Number(c?.zero_price ?? 0),
        receiptOrders: orders,
        receiptAmount: round2(Number(rc?.amt ?? 0)),
        status:
          lines > 0 && orders > 0 ? 'BOTH'
            : lines > 0 ? 'COUNT_ONLY'
              : orders > 0 ? 'RECEIPT_ONLY'
                : 'EMPTY',
      };
    });

    const filtered = all.filter((x) => {
      if (view === 'closed') return x.closed;
      if (view === 'with-count') return x.countLines > 0;
      if (view === 'with-receipt') return x.receiptOrders > 0;
      if (view === 'empty') return x.countLines === 0 && x.receiptOrders === 0;
      return true;
    });

    const summary = {
      periods: all.length,
      closedPeriods: all.filter((x) => x.closed).length,
      countPeriods: all.filter((x) => x.countLines > 0).length,
      receiptPeriods: all.filter((x) => x.receiptOrders > 0).length,
      countLines: all.reduce((s2, x) => s2 + x.countLines, 0),
      receiptOrders: all.reduce((s2, x) => s2 + x.receiptOrders, 0),
      receiptAmount: round2(all.reduce((s2, x) => s2 + x.receiptAmount, 0)),
      /** 有入库但完全没盘点 —— 这些月的盘盈盘亏无从核对 */
      receiptWithoutCount: all.filter((x) => x.receiptOrders > 0 && x.countLines === 0).length,
      periodRange: all.length ? `${all[all.length - 1].periodLabel} ~ ${all[0].periodLabel}` : '',
      years: [...new Set(all.map((x) => x.year))].sort().reverse(),
    };

    const startIdx = (page - 1) * pageSize;
    return {
      items: filtered.slice(startIdx, startIdx + pageSize),
      total: filtered.length, page, pageSize,
      summary,
      filters: { view, year: year || null },
      note: '会计期间主数据取自 kjqj（84 个期间，jz 结账标志全部为 0 —— 现有数据从未结账，'
        + '所以「反结账」没有对象，服务端也没有结账/反结账写通道）。'
        + '盘点明细取自材料盘点单，入库单取自入库单台账。'
        + '两者月份区间完全不相交：盘点只有 202407/202408，入库从 202409 才开始。',
    };
  });

  return routes;
}

/** 支持 query 或 body 两种入参（草稿端点常见）。 */
function pageQueryOf(input: unknown): { query: Record<string, string> } {
  const i = (input ?? {}) as { query?: Record<string, string>; body?: Record<string, unknown> };
  const q = i.query ?? {};
  const b = i.body ?? {};
  const merged: Record<string, string> = { ...q };
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === 'string' || typeof v === 'number') merged[k] = String(v);
  }
  return { query: merged };
}
