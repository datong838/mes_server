/**
 * document-flow.page.ts —— 文档域（知识范围 / 文档任务 / 文档旅程 / 知识任务）
 *
 * 覆盖 7 个前端已声明方法：
 *   KnowledgeScopeApi.list                page/knowledgeScope
 *   DocumentTaskRouteApi.list/createDraft page/documentTaskRoute
 *   DocumentJourneyApi.getJourney         page/documentJourney
 *   KnowledgeTaskApi.listTasks/acceptTask/rejectTask  page/knowledgeTask
 *
 * 真实数据（实测）：`docFileDetails` **22 行**（docCata 0 行 = 无分类树）
 *   字段：docFlowId（流程号）/ fileCaption 标题 / fileVersion A0 / fileState（待审 18、已审 4）
 *        / fileSaveName 文件名 / publishPerson / fileUploadDate / fileDate / fileKeyword / fileSummary / fileCx
 *
 * 因此：
 *   · 文档清单与"旅程"能完全落在真实 22 行上（按 docFlowId + fileVersion 串版本链）
 *   · 分类树（docCata）**不存在**，KnowledgeScope 只按 fileState/关键字分组，不编造分类
 *   · 任务（领取/驳回）老库无表 → 新 kind documentTask / knowledgeTask，但 fileId 必须真实存在
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface DocRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const DOCUMENT_PAGES: DocRouteDef[] = [
  { path: 'page/knowledgeScope', method: 'GET', kind: 'query' },
  { path: 'page/documentTaskRoute', method: 'GET', kind: 'query' },
  { path: 'page/documentTaskRoute/draft', method: 'POST', kind: 'command' },
  { path: 'page/documentJourney', method: 'GET', kind: 'query' },
  { path: 'page/knowledgeTask', method: 'GET', kind: 'query' },
  { path: 'page/knowledgeTask/{}/accept', method: 'POST', kind: 'command' },
  { path: 'page/knowledgeTask/{}/reject', method: 'POST', kind: 'command' },
];

export const KIND_DOC_TASK = 'documentTask';
export const KIND_KNOW_TASK = 'knowledgeTask';

interface DocFile {
  _key: string;
  docFlowId?: string;
  fileCx?: string | number;
  fileCaption?: string;
  fileVersion?: string;
  fileState?: string;
  fileSaveName?: string;
  publishPerson?: string;
  fileUploadDate?: string;
  fileDate?: string;
  fileKeyword?: string;
  fileSummary?: string;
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

/** 文档主键：老表 key（导入时按 docFlowId#fileCx 生成），前端传 docFlowId 也能定位。 */
async function findDoc(pool: Pool, idOrFlow: string): Promise<{ key: string; doc: DocFile } | undefined> {
  const r = await pool.query<{ key: string; doc: DocFile }>(
    `select key, doc from records_data
      where tenant_id=$1 and kind='legacy.full.docFileDetails'
        and (key=$2 or doc->>'docFlowId'=$2 or doc->>'fileSaveName'=$2)
      order by doc->>'fileUploadDate' desc limit 1`, [currentTenantId(), idOrFlow]);
  return r.rows[0];
}

export function createDocumentHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 知识范围：按真实状态/关键字检索（无分类树，如实说明）──
  routes.set('GET page/knowledgeScope', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<DocFile>(pool, {
      table: 'docFileDetails',
      filters: [{ field: 'fileState', value: str(query?.fileState) }],
      allowedFields: ['fileState', 'docFlowId', 'publishPerson'] as const,
      keyword: { fields: ['fileCaption', 'fileKeyword', 'fileSummary', 'fileSaveName'], value: str(query?.keyword) },
      orderBy: { field: 'fileUploadDate', dir: 'desc' },
      page, pageSize,
    });
    const stateCount = await pool.query<{ v: string; c: string }>(
      `select coalesce(doc->>'fileState','(未标)') v, count(*)::text c
         from records_data where tenant_id=$1 and kind='legacy.full.docFileDetails' group by 1 order by 2 desc`,
      [currentTenantId()]);
    // 发布人姓名：老库 docFileDetails.publishPerson 存的是**老系统工号**（22 行全是 '0574'），
    // 新库 employee 4,030 行的 code 是 9 位编码（如 140101001），两套编码体系。
    // 按 discipline「有码无姓名 → 显示原码 + 注明未收录」，这里逐行回 employee 表匹配：
    // 命中给真名，未命中给 null 让页面标「员工主数据未收录」——不猜、不编、也不把 0574 硬塞给某个同名员工。
    const codes = [...new Set(r.items.map((d) => String(d.publishPerson ?? '').trim()).filter(Boolean))];
    const matched = codes.length
      ? await pool.query<{ code: string; name: string }>(
        `select code, name from employee where tenant_id=$1 and code = any($2::text[])`,
        [currentTenantId(), codes])
      : { rows: [] as { code: string; name: string }[] };
    const nameByCode = new Map(matched.rows.map((x) => [x.code, x.name]));
    return {
      items: r.items.map((d) => {
        const publishedBy = String(d.publishPerson ?? '');
        return {
          id: d._key,
          flowId: String(d.docFlowId ?? ''),
          caption: String(d.fileCaption ?? ''),
          version: String(d.fileVersion ?? ''),
          state: String(d.fileState ?? ''),
          fileName: String(d.fileSaveName ?? ''),
          publishedBy,
          publishedByName: nameByCode.get(publishedBy) ?? null,
          publishedByMatched: nameByCode.has(publishedBy),
          uploadedAt: String(d.fileUploadDate ?? ''),
          keyword: String(d.fileKeyword ?? ''),
        };
      }),
      total: r.total, page, pageSize,
      facets: stateCount.rows.map((x) => ({ state: x.v, count: Number(x.c) })),
      note: '现有数据 docCata=0（无分类树），本接口按 fileState 与关键字检索',
    };
  });

  // ── 2) 文档任务（老库无任务表 → 新实体，文件必须真实）────────
  routes.set('GET page/documentTaskRoute', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_DOC_TASK];
    for (const [f, v] of [['status', str(query?.status)], ['assignee', str(query?.assignee)]] as const) {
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

  routes.set('POST page/documentTaskRoute/draft', async (input) => {
    const b = bodyOf(input);
    const fileId = need(str(b.fileId), 'fileId');
    const doc = await findDoc(pool, fileId);
    if (!doc) throw pageFail('DOC_NOT_FOUND', `文档 ${fileId} 不存在（docFileDetails）`, 404);
    const taskType = str(b.taskType) ?? 'review';
    if (!['review', 'revise', 'publish'].includes(taskType)) {
      throw pageFail('INVALID_TASK_TYPE', `taskType 只能是 review/revise/publish：${taskType}`, 400);
    }
    const assignee = need(str(b.assignee), 'assignee');
    const store = storeOf();
    const taskId = str(b.taskId) ?? `${fileId}:${taskType}:${Date.now()}`;
    if (await store.has(KIND_DOC_TASK, taskId)) {
      throw pageFail('ALREADY_EXISTS', `文档任务 ${taskId} 已存在`, 409);
    }
    const payload = {
      taskId, fileId, flowId: String(doc.doc.docFlowId ?? ''),
      caption: String(doc.doc.fileCaption ?? ''),
      taskType, assignee,
      dueDate: str(b.dueDate) ?? null,
      note: str(b.note) ?? '',
      status: 'open',
      createdAt: new Date().toISOString(), createdBy: currentTenantId(),
      version: '1',
      _legacyRef: { kind: 'legacy.full.docFileDetails', key: doc.key },
    };
    await store.insert(KIND_DOC_TASK, taskId, payload);
    return { ...payload, id: taskId };
  });

  // ── 3) 文档旅程：按 docFlowId 串版本链 ──────────────────────
  routes.set('GET page/documentJourney', async (input) => {
    const { query } = asPageInput(input);
    const fileId = need(str(query?.fileId ?? query?.docFlowId), 'fileId');
    const found = await findDoc(pool, fileId);
    if (!found) throw pageFail('DOC_NOT_FOUND', `文档 ${fileId} 不存在`, 404);
    const flowId = String(found.doc.docFlowId ?? '');
    const chain = await pool.query<{ key: string; doc: DocFile }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.docFileDetails' and doc->>'docFlowId'=$2
        order by doc->>'fileVersion', (doc->>'fileCx')::int nulls last`,
      [currentTenantId(), flowId]);
    const store = storeOf();
    const tasks = await store.list<Record<string, unknown>>(KIND_DOC_TASK, { limit: 500 });
    return {
      flowId,
      caption: String(found.doc.fileCaption ?? ''),
      versions: chain.rows.map((v) => ({
        key: v.key,
        version: String(v.doc.fileVersion ?? ''),
        state: String(v.doc.fileState ?? ''),
        fileName: String(v.doc.fileSaveName ?? ''),
        publishedBy: String(v.doc.publishPerson ?? ''),
        uploadedAt: String(v.doc.fileUploadDate ?? ''),
        effectiveDate: String(v.doc.fileDate ?? ''),
      })),
      tasks: tasks.filter((t) => String((t.doc as { flowId?: string }).flowId ?? '') === flowId)
        .map((t) => ({ id: t.key, ...t.doc })),
    };
  });

  // ── 4) 知识任务：派生态（来自真实待审文档）+ 已处理态 ────────
  // 老库没有"知识任务"表，但 docFileDetails 里 fileState='待审' 的 18 份文档就是真实的待办来源。
  // 所以任务列表 = 派生态（每个待审文档一条，id=文档 key）+ 已处理（knowledgeTask 里有记录的覆盖状态）。
  // 这样 accept/reject 作用在**真实文档**上，不是凭空造出来的任务。
  routes.set('GET page/knowledgeTask', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const statusWant = str(query?.status);
    const store = storeOf();
    const handled = await store.list<Record<string, unknown>>(KIND_KNOW_TASK, { limit: 2000 });
    const handledMap = new Map(handled.map((h) => [h.key, h.doc]));
    const pending = await readLegacyPage<DocFile>(pool, {
      table: 'docFileDetails',
      filters: [{ field: 'fileState', value: '待审' }],
      allowedFields: ['fileState'] as const,
      keyword: { fields: ['fileCaption', 'fileSaveName'], value: str(query?.keyword) },
      orderBy: { field: 'fileUploadDate', dir: 'desc' },
      page: 1, pageSize: 500,
    });
    const items: Array<Record<string, unknown>> = [];
    for (const d of pending.items) {
      const h = handledMap.get(d._key);
      items.push({
        id: d._key,
        fileId: d._key,
        flowId: String(d.docFlowId ?? ''),
        caption: String(d.fileCaption ?? ''),
        fileName: String(d.fileSaveName ?? ''),
        version: String(d.fileVersion ?? ''),
        publishedBy: String(d.publishPerson ?? ''),
        uploadedAt: String(d.fileUploadDate ?? ''),
        status: h ? String(h.status ?? 'open') : 'open',
        taskType: h ? String(h.taskType ?? 'review') : 'review',
        rejectReason: h ? (h.rejectReason ?? null) : null,
        handledAt: h ? (h.handledAt ?? null) : null,
      });
    }
    // 已处理但文档已不在待审集里的（例如已审完），也补进来
    for (const [k, h] of handledMap) {
      if (items.some((x) => x.id === k)) continue;
      items.push({ id: k, fileId: k, status: h.status, taskType: h.taskType, caption: '', ...h });
    }
    const filtered = statusWant ? items.filter((x) => x.status === statusWant) : items;
    const start = (page - 1) * pageSize;
    return { items: filtered.slice(start, start + pageSize), total: filtered.length, page, pageSize };
  });

  const knowTaskAction = (action: 'accept' | 'reject') => async (input: unknown) => {
    const id = need(paramsOf(input)['0'], 'taskId');
    const b = bodyOf(input);
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_KNOW_TASK, id);
    if (!cur) {
      // 派生态任务：文档必须真实存在且处于待审
      const doc = await findDoc(pool, id);
      if (!doc) throw pageFail('NOT_FOUND', `知识任务 ${id} 不存在（既无处理记录，也非真实文档）`, 404);
      if (String(doc.doc.fileState ?? '') !== '待审') {
        throw pageFail('INVALID_TRANSITION', `文档 ${id} 当前状态「${String(doc.doc.fileState ?? '')}」，不是待审`, 409);
      }
      const to0 = action === 'accept' ? 'accepted' : 'rejected';
      if (action === 'reject' && !str(b.reason)) throw pageFail('MISSING_REASON', '驳回必须填 reason', 400);
      const created = {
        fileId: doc.key, flowId: String(doc.doc.docFlowId ?? ''), caption: String(doc.doc.fileCaption ?? ''),
        taskType: 'review', status: to0,
        [`${action}edAt`]: new Date().toISOString(),
        [`${action}edBy`]: currentTenantId(),
        ...(action === 'reject' ? { rejectReason: str(b.reason) } : {}),
        version: '1',
        _legacyRef: { kind: 'legacy.full.docFileDetails', key: doc.key },
      };
      await store.insert(KIND_KNOW_TASK, id, created);
      return { id, status: to0, version: 1 };
    }
    const from = String(cur.doc.status ?? '');
    const to = action === 'accept' ? 'accepted' : 'rejected';
    if (from === to) return { id, status: to, replayed: true };
    if (from !== 'open' && from !== 'assigned') {
      throw pageFail('INVALID_TRANSITION', `任务 ${id} 当前 ${from}，不能 ${action}`, 409);
    }
    if (action === 'reject' && !str(b.reason)) {
      throw pageFail('MISSING_REASON', '驳回必须填 reason', 400);
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_KNOW_TASK, id, String(cur.doc.version ?? 1), (d) => ({
      ...d, status: to, version: next,
      [`${action}edAt`]: new Date().toISOString(),
      [`${action}edBy`]: currentTenantId(),
      ...(action === 'reject' ? { rejectReason: str(b.reason) } : {}),
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id, status: to, version: Number(next) };
  };
  routes.set('POST page/knowledgeTask/{}/accept', knowTaskAction('accept'));
  routes.set('POST page/knowledgeTask/{}/reject', knowTaskAction('reject'));

  return routes;
}
