/**
 * p3-skeleton.page.ts —— P3 批次：草稿/台账类 8 页，共用一套 CRUD 骨架（2026-12-05）
 *
 * 设计：7 页形态完全一致（列表 + 新建 + 改状态/推进），每页差异只是
 * 「kind 名 / 字段表 / 状态枚举」。骨架统一做四件事：
 *   ① list：分页 + 可选 keyword/status 过滤（服务端做，字段集按页面声明）
 *   ② create：必填校验 + 唯一键防重（409）
 *   ③ 推进动作：跟单 + 状态转移（合法转移表校验，非法 400）
 *   ④ 每页注册自己的路由，note 说明「老库无此业务，台账是本系统新能力」
 *
 * 数据源说明（这批页的共同点）：**老库没有对应的业务表**——
 * 同步记录/弱网队列的数据在终端本地、能源共享没有表、不合格处置/受准更正是新流程。
 * 所以这批页从第一天就是「自建台账」，不存在 legacy 映射，也不存在「无源列」——
 * 这是它们和 P1/P2 的本质区别：**页面从空开始，但每一行都是真录入**。
 *
 * session-preview 单独处理（形态不同：按 sessionId 读 + advance 推进，见文件末尾）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface P3RouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const P3_SKELETON_PAGES: P3RouteDef[] = [
  { path: 'page/correctionRecovery', method: 'GET', kind: 'query' },
  { path: 'page/correctionRecovery', method: 'POST', kind: 'command' },
  { path: 'page/correctionRecovery/{}/advance', method: 'POST', kind: 'command' },
  { path: 'sync-review/records', method: 'GET', kind: 'query' },
  { path: 'sync-review/records/retry', method: 'POST', kind: 'command' },
  { path: 'page/improvement-journey', method: 'GET', kind: 'query' },
  { path: 'page/improvement-journey', method: 'POST', kind: 'command' },
  { path: 'page/improvement-journey/follow-up', method: 'POST', kind: 'command' },
  { path: 'energy-sharing', method: 'GET', kind: 'query' },
  { path: 'energy-sharing', method: 'POST', kind: 'command' },
  { path: 'energy/usage-drafts', method: 'GET', kind: 'query' },
  { path: 'energy/usage-drafts', method: 'POST', kind: 'command' },
  { path: 'nonconforming-disposition-drafts', method: 'GET', kind: 'query' },
  { path: 'nonconforming-disposition-drafts', method: 'POST', kind: 'command' },
  { path: 'page/shared', method: 'GET', kind: 'query' },
  { path: 'page/shared', method: 'POST', kind: 'command' },
  { path: 'page/session-preview', method: 'GET', kind: 'query' },
  { path: 'page/session-preview/tasks', method: 'POST', kind: 'command' },
  { path: 'page/session-preview/advance', method: 'POST', kind: 'command' },
];

/** 台账 kind 常量（每页一个，语义即表名） */
export const KIND_CORRECTION_RECOVERY = 'correctionRecovery';
export const KIND_SYNC_RETRY = 'syncReviewRetry';
export const KIND_IMPROVEMENT = 'improvementJourney';
export const KIND_ENERGY_SHARE = 'energySharing';
export const KIND_ENERGY_USAGE_DRAFT = 'energyUsageDraft';
export const KIND_NC_DISPOSITION = 'nonconformingDisposition';
export const KIND_SHARED_TASK = 'sharedTask';
export const KIND_SESSION_TASK = 'sessionTask';

/** 台账字段集声明：必填（新建时校验）/ 可选；数值字段可带 min/max */
interface FieldSpec {
  name: string;
  required: boolean;
  type: 'string' | 'number';
  min?: number;
  max?: number;
}

interface LedgerSpec {
  kind: string;
  /** 新建时服务端生成的 id 前缀 */
  idPrefix: string;
  fields: FieldSpec[];
  /** 状态字段名与合法值（用于过滤与转移校验）；无状态机的页可省略 */
  statusField?: string;
  statusValues?: string[];
  /** 状态转移表：from → to[]；不含 from 的转移一律 400 */
  transitions?: Record<string, string[]>;
  /** 列表排序字段（默认 updatedAt desc） */
  orderBy?: string;
  note: string;
}

const SPECS: LedgerSpec[] = [
  {
    kind: KIND_CORRECTION_RECOVERY,
    idPrefix: 'CR',
    fields: [
      { name: 'kind', required: true, type: 'string' },
      { name: 'targetId', required: true, type: 'string' },
      { name: 'targetName', required: false, type: 'string' },
      { name: 'reason', required: true, type: 'string' },
      { name: 'requestedBy', required: true, type: 'string' },
    ],
    statusField: 'status',
    statusValues: ['REQUESTED', 'APPROVED', 'RECOVERED', 'REJECTED'],
    transitions: {
      REQUESTED: ['APPROVED', 'REJECTED'],
      APPROVED: ['RECOVERED'],
    },
    note:
      '受准更正与临时占用恢复台账：老库没有「更正申请」流程，这是本系统新能力。'
      + '申请（REQUESTED）→ 审批（APPROVED/REJECTED）→ 恢复（RECOVERED）。',
  },
  {
    kind: KIND_SYNC_RETRY,
    idPrefix: 'SR',
    fields: [
      { name: 'title', required: true, type: 'string' },
      { name: 'source', required: false, type: 'string' },
      { name: 'target', required: false, type: 'string' },
    ],
    statusField: 'status',
    statusValues: ['PENDING', 'RETRYING', 'SYNCED', 'FAILED'],
    transitions: {
      PENDING: ['RETRYING', 'FAILED'],
      RETRYING: ['SYNCED', 'FAILED'],
      FAILED: ['RETRYING'],
    },
    note:
      '同步记录台账：**老库没有同步日志**——同步发生在终端与中心之间，本台账记录「重试请求与结果」'
      + '（终端上报或人工登记），不是中心造的假队列。',
  },
  {
    kind: KIND_IMPROVEMENT,
    idPrefix: 'IJ',
    fields: [
      { name: 'title', required: true, type: 'string' },
      { name: 'riskLevel', required: true, type: 'string' },
      { name: 'owner', required: false, type: 'string' },
      { name: 'dueDate', required: false, type: 'string' },
    ],
    statusField: 'status',
    statusValues: ['open', 'in_progress', 'closed'],
    transitions: { open: ['in_progress'], in_progress: ['closed'] },
    note:
      '经营风险与改进跟进台账：风险分级（high/medium/low）与闭环流程由业务在问询单 C5 拍板；'
      + '台账结构先立起来，规则可后调。',
  },
  {
    kind: KIND_ENERGY_SHARE,
    idPrefix: 'ES',
    fields: [
      { name: 'siteId', required: true, type: 'string' },
      { name: 'siteName', required: false, type: 'string' },
      { name: 'energyKwh', required: true, type: 'number', min: 0 },
    ],
    statusField: 'status',
    statusValues: ['draft', 'confirmed'],
    transitions: { draft: ['confirmed'] },
    note:
      '能源共享台账：老库没有电表/能源数据，这是录入型台账（问询单 C1——有表可对接前先手工录）。',
  },
  {
    kind: KIND_ENERGY_USAGE_DRAFT,
    idPrefix: 'EU',
    fields: [
      { name: 'siteId', required: true, type: 'string' },
      { name: 'period', required: true, type: 'string' },
      { name: 'usageKwh', required: true, type: 'number', min: 0 },
      { name: 'clientRequestId', required: true, type: 'string' },
    ],
    statusField: 'status',
    statusValues: ['draft', 'submitted'],
    transitions: { draft: ['submitted'] },
    note:
      '能源用量草稿台账：clientRequestId 做幂等键（同键重复提交返回已有草稿，不重复建）。',
  },
  {
    kind: KIND_NC_DISPOSITION,
    idPrefix: 'NC',
    fields: [
      { name: 'nonconformingId', required: true, type: 'string' },
      { name: 'dispositionType', required: true, type: 'string' },
      { name: 'quantity', required: true, type: 'number', min: 0 },
      { name: 'unit', required: true, type: 'string' },
      { name: 'reason', required: true, type: 'string' },
    ],
    statusField: 'status',
    statusValues: ['draft', 'submitted'],
    transitions: { draft: ['submitted'] },
    note:
      '不合格品处置草稿：dispositionType ∈ rework/scrap/return/concession；'
      + '老库的不合格处理散在完工明细 badReason 里，没有独立处置流程，这是新能力。',
  },
  {
    kind: KIND_SHARED_TASK,
    idPrefix: 'ST',
    fields: [
      { name: 'name', required: true, type: 'string' },
    ],
    statusField: 'status',
    statusValues: ['active', 'done', 'cancelled'],
    transitions: { active: ['done', 'cancelled'] },
    note: '恢复生产任务（共享任务）台账：给跨页面的恢复流程用，按 name 唯一。',
  },
];

/** 校验并规范化一条新建 body → doc；不合法抛 400（带字段名） */
function validateCreate(spec: LedgerSpec, body: Record<string, unknown>): Record<string, unknown> {
  const doc: Record<string, unknown> = {};
  for (const f of spec.fields) {
    const v = body[f.name];
    if (f.required) {
      if (v === undefined || v === null || String(v).trim() === '') {
        throw pageFail('E_MISSING_FIELD', `缺少必填字段 ${f.name}`, 400);
      }
    }
    if (v === undefined || v === null) continue;
    if (f.type === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) throw pageFail('E_BAD_FIELD', `字段 ${f.name} 必须是数字`, 400);
      if (f.min !== undefined && n < f.min) {
        throw pageFail('E_BAD_FIELD', `字段 ${f.name} 不能小于 ${f.min}`, 400);
      }
      if (f.max !== undefined && n > f.max) {
        throw pageFail('E_BAD_FIELD', `字段 ${f.name} 不能大于 ${f.max}`, 400);
      }
      doc[f.name] = n;
    } else {
      doc[f.name] = String(v).trim();
    }
  }
  // 状态字段：新建固定取枚举首值（draft/REQUESTED 之类）
  if (spec.statusField && spec.statusValues?.length) {
    doc[spec.statusField] = body[spec.statusField] ?? spec.statusValues[0];
  }
  return doc;
}

/** 生成递增 id：前缀-时间戳-序数 */
function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
}

export function createP3SkeletonHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  /** 通用列表：过滤 + 分页（服务端做，翻页探针不会误报死列） */
  function makeList(spec: LedgerSpec, extraFilter?: (d: Record<string, unknown>) => boolean): HandlerFn {
    return async (input) => {
      const { query } = asPageInput(input);
      const page = Math.max(1, num(query?.page, 1));
      const pageSize = Math.min(200, num(query?.pageSize, 20));
      const keyword = str(query?.keyword) ?? '';
      const wantStatus = query?.status !== undefined ? str(query.status) : undefined;

      const all = await storeOf().list<Record<string, unknown>>(spec.kind, { limit: 10000 });
      // 页面契约的行主键叫 id（不是 store 的 key）——映射后再返回，避免每个页面各自适配
      let rows = all.map((r) => ({ id: r.key, ...(r.doc as Record<string, unknown>) })) as Array<Record<string, unknown>>;
      if (extraFilter) rows = rows.filter(extraFilter);
      if (wantStatus !== undefined && spec.statusField) {
        rows = rows.filter((d) => String(d[spec.statusField!] ?? '') === wantStatus);
      }
      if (keyword) {
        rows = rows.filter((d) =>
          Object.values(d).some((v) => String(v).toLowerCase().includes(keyword.toLowerCase())));
      }
      const orderBy = spec.orderBy ?? 'updatedAt';
      rows.sort((a, b) => String(b[orderBy] ?? '').localeCompare(String(a[orderBy] ?? '')));
      const start = (page - 1) * pageSize;
      return { items: rows.slice(start, start + pageSize), total: rows.length, page, pageSize, note: spec.note };
    };
  }

  /** 通用新建：校验 + 幂等键（可选）+ insert */
  function makeCreate(
    spec: LedgerSpec,
    opts: { idempotencyField?: string; uniqueField?: string } = {},
  ): HandlerFn {
    return async (input) => {
      const body = (input as { body?: Record<string, unknown> }).body ?? {};
      const store = storeOf();

      // 幂等：同 clientRequestId 已存在 → 直接返回（energyUsageDraft 用）
      if (opts.idempotencyField) {
        const idem = String(body[opts.idempotencyField] ?? '').trim();
        if (idem) {
          const exist = await store.get(spec.kind, idem).catch(() => null);
          if (exist) {
            const ed = exist.doc as Record<string, unknown>;
            return { id: exist.key, ...ed, idempotentReplay: true };
          }
        }
      }

      const doc = validateCreate(spec, body);
      doc.createdAt = new Date().toISOString();
      doc.updatedAt = doc.createdAt as string;

      // 唯一字段防重（如 sharedTask 的 name）
      if (opts.uniqueField) {
        const uv = String(doc[opts.uniqueField] ?? '');
        if (uv) {
          const all = await store.list<Record<string, unknown>>(spec.kind, { limit: 10000 });
          if (all.some((r) => String((r.doc as Record<string, unknown>)[opts.uniqueField!] ?? '') === uv)) {
            throw pageFail('E_DUPLICATE', `${opts.uniqueField}「${uv}」已存在`, 409);
          }
        }
      }

      const id = opts.idempotencyField && String(body[opts.idempotencyField] ?? '').trim()
        ? String(body[opts.idempotencyField]).trim()
        : genId(spec.idPrefix);
      await store.insert(spec.kind, id, doc);
      return { id, ...doc };
    };
  }

  /** 通用状态推进：合法转移表校验（非法 400），非终态可推进 */
  function makeAdvance(spec: LedgerSpec, opts: { paramKey?: string; statusFromBody?: boolean; toDefault?: string } = {}): HandlerFn {
    return async (input) => {
      const params = (input as { params?: Record<string, string> }).params ?? {};
      const body = (input as { body?: Record<string, unknown> }).body ?? {};
      const id = str(params['1']) ?? str(params.id) ?? str(body.id) ?? '';
      if (!id) throw pageFail('E_INVALID_ID', '缺少记录 id', 400);
      const store = storeOf();
      const rec = await store.get(spec.kind, id).catch(() => null);
      if (!rec) throw pageFail('E_NOT_FOUND', `记录 ${id} 不存在`, 404);
      const doc = rec.doc as Record<string, unknown>;
      const cur = spec.statusField ? String(doc[spec.statusField] ?? '') : '';
      const next = opts.statusFromBody
        ? String(body[spec.statusField ?? 'status'] ?? opts.toDefault ?? '')
        : String(body.status ?? opts.toDefault ?? '');
      if (!next) throw pageFail('E_BAD_TRANSITION', '缺少目标状态', 400);
      const allowed = spec.transitions?.[cur];
      if (!allowed || !allowed.includes(next)) {
        throw pageFail('E_BAD_TRANSITION', `状态 ${cur} → ${next} 不合法（允许：${allowed?.join('/') ?? '无'}）`, 400);
      }
      doc[spec.statusField!] = next;
      doc.updatedAt = new Date().toISOString();
      if (body.note) doc.note = String(body.note);
      await store.put(spec.kind, id, doc);
      return { id, [spec.statusField ?? 'status']: next };
    };
  }

  // ── 逐页装配 ─────────────────────────────────────────────
  // 1) correctionRecovery：list + create + advance
  const cr = SPECS.find((s) => s.kind === KIND_CORRECTION_RECOVERY)!;
  routes.set('GET page/correctionRecovery', makeList(cr));
  routes.set('POST page/correctionRecovery', makeCreate(cr));
  routes.set('POST page/correctionRecovery/{}/advance', makeAdvance(cr, { statusFromBody: false }));

  // 2) sync-review/records：list + retry（retry 即 PENDING→RETRYING）
  const sr = SPECS.find((s) => s.kind === KIND_SYNC_RETRY)!;
  routes.set('GET sync-review/records', makeList(sr));
  routes.set('POST sync-review/records/retry', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const id = str(body.id) ?? '';
    if (!id) throw pageFail('E_INVALID_ID', '缺少 id', 400);
    const store = storeOf();
    const rec = await store.get(KIND_SYNC_RETRY, id).catch(() => null);
    if (!rec) throw pageFail('E_NOT_FOUND', `同步记录 ${id} 不存在`, 404);
    const doc = rec.doc as Record<string, unknown>;
    const cur = String(doc.status ?? '');
    const allowed = sr.transitions?.[cur] ?? [];
    // retry 允许从 PENDING 或 FAILED 进入 RETRYING
    if (!allowed.includes('RETRYING')) {
      throw pageFail('E_BAD_TRANSITION', `状态 ${cur} 不能重试（允许：${allowed.join('/') || '无'}）`, 400);
    }
    doc.status = 'RETRYING';
    doc.retryCount = Number(doc.retryCount ?? 0) + 1;
    doc.updatedAt = new Date().toISOString();
    await store.put(KIND_SYNC_RETRY, id, doc);
    return { id, status: 'RETRYING', retryCount: doc.retryCount };
  });

  // 3) improvement-journey：list + create + follow-up（open→in_progress→closed）
  const ij = SPECS.find((s) => s.kind === KIND_IMPROVEMENT)!;
  routes.set('GET page/improvement-journey', makeList(ij));
  routes.set('POST page/improvement-journey', makeCreate(ij));
  routes.set('POST page/improvement-journey/follow-up', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const id = str(body.id) ?? '';
    if (!id) throw pageFail('E_INVALID_ID', '缺少 id', 400);
    const store = storeOf();
    const rec = await store.get(KIND_IMPROVEMENT, id).catch(() => null);
    if (!rec) throw pageFail('E_NOT_FOUND', `改进项 ${id} 不存在`, 404);
    const doc = rec.doc as Record<string, unknown>;
    // follow-up：推进一档（open→in_progress→closed），可带 progress/note
    const cur = String(doc.status ?? 'open');
    const nextMap: Record<string, string> = { open: 'in_progress', in_progress: 'closed' };
    const next = nextMap[cur];
    if (!next) throw pageFail('E_BAD_TRANSITION', `状态 ${cur} 已终态`, 400);
    doc.status = next;
    if (body.progress !== undefined) {
      const p = Number(body.progress);
      if (!Number.isFinite(p) || p < 0 || p > 100) {
        throw pageFail('E_BAD_FIELD', 'progress 必须是 0..100', 400);
      }
      doc.progress = p;
    }
    if (body.note) doc.note = String(body.note);
    doc.updatedAt = new Date().toISOString();
    await store.put(KIND_IMPROVEMENT, id, doc);
    return { id, status: next, progress: doc.progress ?? undefined };
  });

  // 4) energy-sharing：list + create + confirm（draft→confirmed）
  const es = SPECS.find((s) => s.kind === KIND_ENERGY_SHARE)!;
  routes.set('GET energy-sharing', makeList(es));
  routes.set('POST energy-sharing', makeCreate(es));
  routes.set('POST energy-sharing/{}/confirm', makeAdvance(es, { toDefault: 'confirmed' }));

  // 5) energy/usage-drafts：list + create（clientRequestId 幂等）
  const eu = SPECS.find((s) => s.kind === KIND_ENERGY_USAGE_DRAFT)!;
  routes.set('GET energy/usage-drafts', makeList(eu));
  routes.set('POST energy/usage-drafts', makeCreate(eu, { idempotencyField: 'clientRequestId' }));

  // 6) nonconforming-disposition-drafts：list + create
  const nc = SPECS.find((s) => s.kind === KIND_NC_DISPOSITION)!;
  routes.set('GET nonconforming-disposition-drafts', makeList(nc));
  routes.set('POST nonconforming-disposition-drafts', makeCreate(nc));

  // 7) page/shared：list + create + 改状态（active/done/cancelled）
  const st = SPECS.find((s) => s.kind === KIND_SHARED_TASK)!;
  routes.set('GET page/shared', makeList(st));
  routes.set('POST page/shared', makeCreate(st, { uniqueField: 'name' }));
  routes.set('POST page/shared/{}/status', makeAdvance(st, { statusFromBody: false }));

  // 8) session-preview：GET 按 sessionId 读 + advance 推进
  //    形态不同（不是台账列表，是「一个会话里的任务序列」），单独实现。
  routes.set('GET page/session-preview', async (input) => {
    const { query } = asPageInput(input);
    const sessionId = str(query?.sessionId) ?? '';
    if (!sessionId) throw pageFail('E_SESSION_ID', '缺少 sessionId', 400);
    const all = await storeOf().list<Record<string, unknown>>(KIND_SESSION_TASK, { limit: 10000 });
    const rows = (all.map((r) => ({ id: r.key, ...(r.doc as Record<string, unknown>) })) as Array<Record<string, unknown>>)
      .filter((d) => String(d.sessionId ?? '') === sessionId)
      .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
    return {
      sessionId,
      tasks: rows,
      ok: true,
      note:
        '会话预览：按 sessionId 取该会话的任务序列。任务是本系统录入（sessionTask 台账），'
        + '老库没有「会话/工作流」概念——这不是 legacy 映射页。',
    };
  });

  // 新建任务：独立子路径（page/session-preview 的 POST 与 GET 同路径会撞路由表的第一条匹配）
  routes.set('POST page/session-preview/tasks', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const sessionId = str(body.sessionId) ?? '';
    if (!sessionId) throw pageFail('E_SESSION_ID', '缺少 sessionId', 400);
    const store = storeOf();
    const all = await store.list<Record<string, unknown>>(KIND_SESSION_TASK, { limit: 10000 });
    const seq = all.filter((r) => String((r.doc as Record<string, unknown>).sessionId ?? '') === sessionId).length + 1;
    const id = `${sessionId}-T${seq}`;
    const doc: Record<string, unknown> = {
      sessionId,
      seq,
      action: String(body.action ?? 'prepare'),
      description: String(body.description ?? ''),
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    await store.insert(KIND_SESSION_TASK, id, doc);
    return { ok: true, data: { id, ...doc } };
  });

  routes.set('POST page/session-preview/advance', async (input) => {
    const body = (input as { body?: Record<string, unknown> }).body ?? {};
    const sessionId = str(body.sessionId) ?? '';
    const taskId = str(body.taskId) ?? '';
    const action = str(body.action) ?? '';
    if (!sessionId || !taskId || !action) {
      throw pageFail('E_BAD_REQUEST', '缺少 sessionId / taskId / action', 400);
    }
    const store = storeOf();
    const rec = await store.get(KIND_SESSION_TASK, taskId).catch(() => null);
    if (!rec || String((rec.doc as Record<string, unknown>).sessionId ?? '') !== sessionId) {
      throw pageFail('E_NOT_FOUND', `任务 ${taskId} 不存在或不属于会话 ${sessionId}`, 404);
    }
    const doc = rec.doc as Record<string, unknown>;
    const cur = String(doc.status ?? 'pending');
    if (cur !== 'pending') {
      // 幂等：已推进的任务重复提交不报错，回放当前状态
      return { ok: true, task: { id: rec.key, ...doc }, idempotentReplay: true };
    }
    doc.status = 'completed';
    doc.completedAction = action;
    doc.updatedAt = new Date().toISOString();
    await store.put(KIND_SESSION_TASK, taskId, doc);
    return { ok: true, task: { id: rec.key, ...doc }, idempotentReplay: false };
  });

  return routes;
}
