/**
 * schedule-drafts.page.ts —— 排程草案的持久化（2026-12-14，P16 §38）
 *
 * 为什么建：排程台「采纳为排程草案」原来写 `/api/chat/state`，但后端**没有这个路由**，
 * 实际只落在浏览器 localStorage（`mes-schedule-drafts-v1`）。后果：
 *   · 页面写着「已写入排程草案 SC-DRAFT-…」，换一台机器/换一个人就看不到；
 *   · 派工交接页读不到别人采纳的草案，只能读自己浏览器的；
 *   · 页面脚注「存于本机 sqlite」与事实不符（是 localStorage）。
 *
 * 数据事实：库内没有 schedule_draft / schedule_plan 表（0 行），
 * 所以草案是本系统新实体，按新 MES 设计意图落 records_data（kind=scheduleDraft），
 * 不做假历史、不预置示例草案。
 *
 * 端点：
 *   GET  page/schedule-drafts                → { items, total, source:'server' }
 *   POST page/schedule-drafts/bulk           → 按 id upsert 一批（前端保存整表语义）
 *   POST page/schedule-drafts/{id}/status    → 状态流转 draft→reviewing→approved→dispatched，事件追加
 */
import { randomUUID, createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, str } from './page-support.js';
import { currentPrincipal, currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { resolveActorAccount } from '../collaboration/task-ontology.js';
import { writeStateTransitionInTx } from '../state/businessStateEvent.js';
import {
  resolveScheduleSessionOperator, collectPlanAssignments, assignmentWindow, insertMany,
} from '../planning/schedulePublish.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hexOf(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export const KIND_SCHEDULE_DRAFT = 'scheduleDraft';
export const KIND_SCHEDULE_ADJUST_RUN = 'scheduleAdjustRun';
// 2026-12-16：正式排期——approved 草案发布时按日写入（key=date），排程台/后续 AI 增量优先读它；旧发布归档在 Archive
export const KIND_SCHEDULE_PLAN_RELEASE = 'schedulePlanRelease';
export const KIND_SCHEDULE_PLAN_RELEASE_ARCHIVE = 'schedulePlanReleaseArchive';

/** 方案状态链：draft → reviewing → approved → dispatched；评审可退回（→draft） */
const PLAN_STATUS = ['draft', 'reviewing', 'approved', 'dispatched'] as const;

/** 允许的流转（from → 可到的 to 集合）。退回是业务动作，单独记事件类型 returned。 */
const ALLOWED: Record<string, readonly string[]> = {
  draft: ['reviewing'],
  reviewing: ['approved', 'draft'],
  approved: ['dispatched', 'draft'],
  dispatched: [],
};

/** 事件类型名（退回时 type 记 returned，其余与目标状态同名） */
const EVENT_TYPE: Record<string, string> = {
  draft: 'returned',
  reviewing: 'submitted',
  approved: 'approved',
  dispatched: 'dispatched',
};

export interface ScheduleDraftRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'query' | 'command';
}

export const SCHEDULE_DRAFT_PAGES: ScheduleDraftRouteDef[] = [
  { path: 'page/schedule-drafts', method: 'GET', kind: 'query' },
  { path: 'page/schedule-drafts/bulk', method: 'POST', kind: 'command' },
  { path: 'page/schedule-drafts/adopt', method: 'POST', kind: 'command' },
  { path: 'page/schedule-drafts/delete', method: 'POST', kind: 'command' },
  { path: 'page/schedule-drafts/{}/status', method: 'POST', kind: 'command' },
  { path: 'page/schedule-drafts/{}/publish', method: 'POST', kind: 'command' },
];

function storeOf(pool: Pool): ReturnType<typeof createJsonStore> {
  return createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });
}

export function createScheduleDraftHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/schedule-drafts', async () => {
    // 列表只回轻量元数据：mergedPlan / mergedPlans（完整排期 ~800KB/天/份）不进列表，点「查看」时由 schedule-plan?draft= 按日期单独取。
    const tenantId = currentTenantId();
    const r = await pool.query<{ key: string; doc: Record<string, unknown>; has_merged: boolean }>(
      `select key,
              (doc - 'mergedPlan' - 'mergedPlans' - 'changes' - 'structured' - 'markdown') as doc,
              (coalesce(doc ? 'mergedPlans', false) or coalesce(doc ? 'mergedPlan', false)) as has_merged
         from records_data
        where tenant_id = $1::uuid and kind = $2
        order by coalesce(doc->>'createdAt', created_at::text) asc, key asc
        limit 5000`,
      [tenantId, KIND_SCHEDULE_DRAFT],
    );
    const items = r.rows.map((row) => {
      const doc = (row.doc ?? {}) as Record<string, unknown>;
      const planDates = Array.isArray(doc.planDates) ? doc.planDates : (doc.planDate ? [doc.planDate] : []);
      return { ...doc, id: String(row.key), planDates, hasMergedPlan: !!row.has_merged };
    });
    return {
      items,
      total: items.length,
      source: 'server',
      note: '排程草案（本系统新实体）。采纳只写草案，不派工、不改正式工单；有整合排期的草案可点「查看」用当日总览/按车间看/按班组师傅查看。',
    };
  });

  // 采纳落盘：前端只传小 JSON（草案号 + 本次 AI 运行 eventId），服务端把 mergedPlan（完整排期）写进独立草案记录。
  // 为什么不在前端传 mergedPlan：HTTP 请求体上限 256KB，而完整排期 ~800KB；且 mergedPlan 由服务端生成，避免前端篡改。
  routes.set('POST page/schedule-drafts/adopt', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const id = str(b.id) ?? '';
    const eventId = str(b.eventId) ?? '';
    if (!/^SC-DRAFT-\d{8}-\d{2,}$/.test(id)) throw pageFail('E_BAD_FIELD', '草案号格式应为 SC-DRAFT-YYYYMMDD-NN', 400);
    if (!eventId) throw pageFail('E_BAD_FIELD', '缺少 eventId（本次 AI 排班运行标识）', 400);
    const store = storeOf(pool);
    const existed = await store.get<Record<string, unknown>>(KIND_SCHEDULE_DRAFT, id);
    if (existed !== undefined) throw pageFail('DRAFT_EXISTS', `草案 ${id} 已存在，请刷新后重试`, 409);
    const runRec = await store.get<Record<string, any>>(KIND_SCHEDULE_ADJUST_RUN, eventId);
    if (runRec === undefined) throw pageFail('RUN_NOT_FOUND', `未找到 AI 调整记录 ${eventId}（可能已过期，请重新执行排程）`, 404);
    const run = runRec.doc;
    // 2026-12-15：支持多日草案——run.mergedPlans{date: PlanDoc}（单日旧运行退回 mergedPlan）
    const mergedPlans: Record<string, any> = {};
    if (run?.mergedPlans && typeof run.mergedPlans === 'object' && !Array.isArray(run.mergedPlans)) {
      for (const [d, p] of Object.entries(run.mergedPlans as Record<string, any>)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && p && Array.isArray(p.assignments)) mergedPlans[d] = p;
      }
    }
    if (!Object.keys(mergedPlans).length && run?.mergedPlan && Array.isArray(run.mergedPlan.assignments)) {
      const d = String(run.mergedPlan.date ?? run.date ?? '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) mergedPlans[d] = run.mergedPlan;
    }
    const planDates = Object.keys(mergedPlans).sort();
    if (!planDates.length) {
      throw pageFail('NO_MERGED_PLAN', '本次 AI 结果没有可落地的调整项，不能生成整合排期', 400);
    }
    const firstDate = planDates[0];
    const mp = mergedPlans[firstDate];
    const nowIso = new Date().toISOString();
    const at = str(b.at) ?? nowIso;
    const changes = Array.isArray(run.changes) ? run.changes : [];
    const record: Record<string, unknown> = {
      id,
      at,
      createdAt: at,
      updatedAt: at,
      version: '1',
      templateId: str(b.templateId) ?? '',
      title: str(b.title) ?? '排程方案',
      headline: str(b.headline) ?? (run.parsed?.headline ?? ''),
      owner: str(b.owner) ?? (run.parsed?.owner ?? ''),
      status: 'draft',
      source: 'ai-schedule-adjust',
      planDate: firstDate,
      planDates,
      model: run.model ?? '',
      eventId,
      changeCount: changes.length,
      structured: run.parsed ?? null,
      changes,
      mergedPlans,
      mergedPlan: mp,
      baseline: run.baseline ?? null,
    };
    await store.insert(KIND_SCHEDULE_DRAFT, id, record);
    return {
      ok: true,
      id,
      planDate: record.planDate,
      planDates,
      dates: planDates,
      changeCount: record.changeCount,
      hasMergedPlan: true,
      title: record.title,
      headline: record.headline,
      owner: record.owner,
      at,
    };
  });

  // 删除草案：只删这一条草案记录（含它的整合排期），基线 schedulePlanDay 不动；已进入评审/派工的草案不允许删。
  routes.set('POST page/schedule-drafts/delete', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const id = str(b.id) ?? '';
    if (!/^SC-DRAFT-\d{8}-\d{2,}$/.test(id)) throw pageFail('E_BAD_FIELD', '草案号格式应为 SC-DRAFT-YYYYMMDD-NN', 400);
    const store = storeOf(pool);
    const cur = await store.get<Record<string, unknown>>(KIND_SCHEDULE_DRAFT, id);
    if (cur === undefined) throw pageFail('NOT_FOUND', `草案 ${id} 不存在（可能已被删除）`, 404);
    const status = String(cur.doc?.status ?? 'draft');
    if (status === 'dispatched') {
      throw pageFail('DRAFT_LOCKED', `草案 ${id} 已发布（dispatched），禁止删除；修改请走新修订版本`, 409);
    }
    if (status !== 'draft') {
      throw pageFail('DRAFT_LOCKED', `草案 ${id} 当前状态为 ${status}（已提交评审或之后），不能删除`, 409);
    }
    const removed = await store.remove(KIND_SCHEDULE_DRAFT, id);
    if (!removed) throw pageFail('NOT_FOUND', `草案 ${id} 删除失败`, 404);
    return { ok: true, id, deleted: true, planDate: cur.doc?.planDate ?? null };
  });

  // 前端「保存整表」语义：逐条按 id upsert（不删除，删除需单独端点）
  routes.set('POST page/schedule-drafts/bulk', async (input) => {
    const { body } = asPageInput(input);
    const raw = (body as { items?: unknown } | undefined)?.items;
    if (!Array.isArray(raw)) throw pageFail('E_BAD_FIELD', 'items 必须是数组', 400);
    const store = storeOf(pool);
    let saved = 0;
    for (const item of raw) {
      const doc = item as Record<string, unknown>;
      const id = String(doc?.id ?? '').trim();
      if (!id) continue;
      const prev = await store.get<Record<string, unknown>>(KIND_SCHEDULE_DRAFT, id);
      const nowIso = new Date().toISOString();
      if (prev === undefined) {
        // 新草案只允许从 draft 初始态进入（不允许 bulk 绕过状态链直接造出 approved/dispatched）
        await store.insert(KIND_SCHEDULE_DRAFT, id, {
          ...doc,
          status: 'draft',
          createdAt: str(doc.createdAt) ?? nowIso,
          updatedAt: nowIso,
          version: '1',
        });
      } else {
        const prevStatus = String(prev.doc?.status ?? 'draft');
        if (prevStatus === 'dispatched') {
          throw pageFail('DRAFT_LOCKED', `草案 ${id} 已发布（dispatched），禁止覆盖修改；修改请走新修订版本`, 409);
        }
        // 状态、发布记录与事件只经状态端点/publish 变更，bulk 不得改写
        const version = String(Number(prev.doc.version ?? 1) + 1);
        await store.put(KIND_SCHEDULE_DRAFT, id, {
          ...prev.doc, ...doc,
          status: prevStatus,
          published: prev.doc.published,
          events: prev.doc.events,
          updatedAt: nowIso, version,
        });
      }
      saved += 1;
    }
    return { ok: true, saved };
  });

  routes.set('POST page/schedule-drafts/{}/status', async (input) => {
    const boxed = asPageInput(input);
    const params = (input as { params?: Record<string, string> } | undefined)?.params ?? {};
    const body = (boxed.body ?? {}) as Record<string, unknown>;
    // 框架把第一个 {} 放在 params['0']（见 order-production 的 orders/{}/walkthrough）
    const id = str(params['0']) ?? str(params['1']) ?? str(body.id) ?? '';
    if (!id) throw pageFail('E_INVALID_ID', '缺少草案号', 400);
    const want = str(body.status) ?? '';
    const note = str(body.note) ?? '';
    if (!PLAN_STATUS.includes(want as (typeof PLAN_STATUS)[number])) {
      throw pageFail('E_BAD_FIELD', `status 只能是 draft/reviewing/approved/dispatched（收到 ${want}）`, 400);
    }
    if (want === 'dispatched') {
      throw pageFail('E_USE_PUBLISH', 'dispatched 只能通过 POST page/schedule-drafts/{}/publish 发布进入（同事务写派工与资源预约）', 400);
    }
    // B05：操作人取服务端会话（忽略请求体 by/byCode；未登录/未绑定员工 401/403）
    if (!currentPrincipal()) {
      throw pageFail('NO_SESSION', '未登录：排程评审流转必须由服务端会话确认操作人（请求体 by/byCode 一律忽略）', 401);
    }
    const operator = await resolveScheduleSessionOperator(pool, currentTenantId());
    const by = operator.name;
    const byCode = operator.code;
    const store = storeOf(pool);
    const cur = await store.get<Record<string, unknown>>(KIND_SCHEDULE_DRAFT, id);
    if (cur === undefined) throw pageFail('E_NOT_FOUND', `排程草案 ${id} 不存在`, 404);
    const from = String(cur.doc.status ?? 'draft');
    if (from === 'dispatched') {
      throw pageFail('DRAFT_LOCKED', `草案 ${id} 已发布（dispatched），禁止退回、删除或重复流转；修改请走新修订版本`, 409);
    }
    if (from === want) return { id, status: want, replayed: true, by, byCode };
    const allow = ALLOWED[from] ?? [];
    if (!allow.includes(want)) {
      throw pageFail('E_INVALID_TRANSITION', `草案 ${id} 当前 ${from}，不能到 ${want}（允许：${allow.join('/') || '无'}）`, 409);
    }
    // 生成派工任务必须带真实任务行：不接受空数组，也不替调用方编任务
    let tasks: Array<Record<string, unknown>> | undefined;
    if (want === 'dispatched') {
      const raw = (body as { tasks?: unknown }).tasks;
      if (!Array.isArray(raw) || raw.length === 0) {
        throw pageFail('E_MISSING_TASKS', '生成派工任务必须提供 tasks（草案本身不含结构化任务明细）', 400);
      }
      tasks = raw.map((t, i) => {
        const x = (t ?? {}) as Record<string, unknown>;
        const op = str(x.op) ?? '';
        const line = str(x.line) ?? '';
        const shift = str(x.shift) ?? '';
        if (!op || !line || !shift) {
          throw pageFail('E_BAD_FIELD', `tasks[${i}] 缺少 op/line/shift`, 400);
        }
        return { id: str(x.id) ?? `PT-${i + 1}`, op, line, shift, scope: str(x.scope) ?? '', status: str(x.status) ?? 'pending' };
      });
    }
    const events = Array.isArray(cur.doc.events) ? cur.doc.events : [];
    const version = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_SCHEDULE_DRAFT, id, String(cur.doc.version ?? 1), (d) => ({
      ...d,
      status: want,
      version,
      updatedAt: new Date().toISOString(),
      ...(tasks ? { tasks } : {}),
      events: [...events, { at: new Date().toISOString(), type: EVENT_TYPE[want] ?? want, by, byCode, note }],
    }));
    if (!up) throw pageFail('E_VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id, status: want, version: Number(version), by, byCode, operatorSource: operator.source };
  });

  // B05（2026-12-17）：发布并入状态链 —— 只有 approved 草案可发布：
  //   ① 操作人取服务端会话（不信任请求体 by/byCode；未登录/未绑定员工 401/403）；
  //   ② 单事务：CAS approved→dispatched（records_data 草案）→ 写 command_receipt →
  //      建 schedule_revision（draft→published，经 B07 事件服务写 business_state_event(_data)）→
  //      写 dispatch_order/item/event 与 schedule_assignment → 写 schedulePlanRelease（仅读模型快照）；
  //      任一步失败整体回滚；
  //   ③ 已 dispatched 锁定：重复发布/退回/删除均 409，修改走新修订版本。
  routes.set('POST page/schedule-drafts/{}/publish', async (input) => {
    const boxed = asPageInput(input);
    const params = (input as { params?: Record<string, string> } | undefined)?.params ?? {};
    const body = (boxed.body ?? {}) as Record<string, unknown>;
    const id = str(params['0']) ?? str(body.id) ?? '';
    if (!id) throw pageFail('E_INVALID_ID', '缺少草案号', 400);
    const note = str(body.note) ?? '';
    const idemInput = str(body.idempotencyKey) ?? '';
    // 请求体里的 by/byCode 一律忽略：操作人只取服务端会话
    if (!currentPrincipal()) {
      throw pageFail('NO_SESSION', '未登录：排程发布必须由服务端会话确认操作人（请求未携带鉴权主体；请求体 by/byCode 一律忽略）', 401);
    }
    const tenantId = currentTenantId();
    const operator = await resolveScheduleSessionOperator(pool, tenantId);
    const nowIso = new Date().toISOString();

    const client = await pool.connect();
    try {
      await client.query('begin');
      const store = createJsonStore({ db: client, tenantId, now: () => new Date() });
      const cur = await store.get<Record<string, any>>(KIND_SCHEDULE_DRAFT, id);
      if (cur === undefined) throw pageFail('E_NOT_FOUND', `排程草案 ${id} 不存在`, 404);
      const status = String(cur.doc.status ?? 'draft');
      if (status === 'dispatched') {
        throw pageFail('DRAFT_LOCKED', `草案 ${id} 已发布（dispatched），禁止重复发布、退回或删除；修改请走新修订版本`, 409);
      }
      if (status !== 'approved') {
        throw pageFail('E_INVALID_STATE', `草案 ${id} 当前状态 ${status}，需先提交评审并评审通过（approved）后才能发布为正式排期`, 409);
      }
      const { planDates, byDate } = collectPlanAssignments(cur.doc);
      if (!planDates.length) throw pageFail('NO_MERGED_PLAN', `草案 ${id} 没有整合排期，不能发布为正式排期`, 400);

      const allRows = planDates.flatMap((d) => byDate.get(d) ?? []);
      // 员工：必须为真实存在且在职（派工明细 assignee 外键 + 资格复核的最底线）
      const empIds = [...new Set(allRows.map((r) => r.employeeId).filter((x) => UUID_RE.test(x)))];
      const empRes = await client.query<{ id: string; code: string | null; name: string | null; status: string }>(
        `select id::text as id, code, name, status from employee where tenant_id = $1 and id = any($2::uuid[])`,
        [tenantId, empIds],
      );
      const empMap = new Map(empRes.rows.map((e) => [e.id, e]));
      for (const r of allRows) {
        if (!UUID_RE.test(r.employeeId)) throw pageFail('E_BAD_PLAN', `排期 ${r.date} 分配 ${r.assignmentKey} employeeId 非法`, 400);
        const emp = empMap.get(r.employeeId);
        if (!emp) throw pageFail('E_BAD_PLAN', `排期 ${r.date} 分配 ${r.assignmentKey} 的员工 ${r.employeeId} 不存在`, 400);
        if (emp.status !== 'active') throw pageFail('E_BAD_PLAN', `排期 ${r.date} 分配 ${r.assignmentKey} 的员工 ${emp.name ?? emp.id} 已离职，不能派工`, 409);
      }
      const orderNos = [...new Set(allRows.map((r) => r.orderNo).filter(Boolean))];
      const poRes = await client.query<{ id: string; order_no: string; site_id: string }>(
        `select id::text as id, order_no, site_id::text as site_id
           from production_order where tenant_id = $1 and order_no = any($2::text[])`,
        [tenantId, orderNos],
      );
      const poByNo = new Map(poRes.rows.map((r) => [r.order_no, r]));
      // work_operation：同订单多道工序时取 sequence_no 最小的一道挂接资源预约（真表外键，不造行）
      const woRes = await client.query<{ id: string; order_no: string; uom_id: string }>(
        `select distinct on (po.order_no) wo.id::text as id, po.order_no, wo.uom_id::text as uom_id
           from work_operation wo
           join production_order po on po.tenant_id = wo.tenant_id and po.id = wo.production_order_id
          where wo.tenant_id = $1 and po.order_no = any($2::text[])
          order by po.order_no, wo.sequence_no asc, wo.id asc`,
        [tenantId, orderNos],
      );
      const woByOrder = new Map(woRes.rows.map((r) => [r.order_no, r]));
      const teamRes = await client.query<{ id: string; code: string }>(
        `select id::text as id, code from team where tenant_id = $1`,
        [tenantId],
      );
      const teamByCode = new Map(teamRes.rows.map((r) => [r.code, r.id]));

      // 正式排程修订（schedule_revision 3 态 draft/published/superseded 的承载体，状态经事件服务迁移）
      let siteId: string | null = null;
      const srSite = await client.query<{ site_id: string }>(
        `select site_id::text as site_id from schedule_revision where tenant_id = $1 order by revision_no desc limit 1`,
        [tenantId],
      );
      siteId = srSite.rows[0]?.site_id ?? [...poByNo.values()][0]?.site_id ?? null;
      if (!siteId) {
        const st = await client.query<{ id: string }>(
          `select id::text as id from site where tenant_id = $1 order by id limit 1`, [tenantId]);
        siteId = st.rows[0]?.id ?? null;
      }
      if (!siteId) throw pageFail('E_NO_SITE', '租户没有站点主档，无法建立正式排程修订', 400);
      const revNoRes = await client.query<{ n: string }>(
        `select (coalesce(max(revision_no), 0) + 1)::text as n
           from schedule_revision where tenant_id = $1 and site_id = $2::uuid`,
        [tenantId, siteId],
      );
      const revisionNo = Number(revNoRes.rows[0]?.n ?? 1);
      const revisionId = randomUUID();
      const horizonStart = new Date(`${planDates[0]}T00:00:00+08:00`);
      const lastDay = new Date(`${planDates[planDates.length - 1]}T00:00:00+08:00`);
      const horizonEnd = new Date(lastDay.getTime() + 24 * 60 * 60 * 1000);
      const revSource = cur.doc.source === 'ai-schedule-adjust' ? 'optimizer' : 'manual';
      await client.query(
        `insert into schedule_revision
           (id, tenant_id, created_at, updated_at, row_version, site_id, revision_no, horizon_start, horizon_end, source, status)
         values ($1, $2, now(), now(), 1, $3::uuid, $4, $5::timestamptz, $6::timestamptz, $7, 'draft')`,
        [revisionId, tenantId, siteId, revisionNo, horizonStart.toISOString(), horizonEnd.toISOString(), revSource],
      );

      // 命令回执：actor 取会话操作人的账号（外键 user_account）
      const actorAccount = await resolveActorAccount(client, tenantId, operator.employeeId);
      const versionBefore = String(cur.doc.version ?? 1);
      const idempotencyKey = idemInput || `publish-schedule:${id}:v${versionBefore}`;
      if (idempotencyKey.length > 128) throw pageFail('E_BAD_FIELD', 'idempotencyKey 不能超过 128 字符', 400);
      const payloadDigest = hexOf(JSON.stringify({
        draftId: id, version: versionBefore, planDates, note, operatorEmployeeId: operator.employeeId,
      }));
      const dup = await client.query<{ id: string }>(
        `select id::text as id from command_receipt
          where tenant_id = $1 and command_code = 'schedule.publishDraft' and idempotency_key = $2`,
        [tenantId, idempotencyKey],
      );
      if (dup.rows[0]) throw pageFail('IDEMPOTENCY_CONFLICT', `幂等键 ${idempotencyKey} 已用于其它排程发布请求`, 409);
      const receiptId = randomUUID();
      await client.query(
        `insert into command_receipt
           (id, tenant_id, created_at, row_version, command_code, idempotency_key, payload_digest, actor_id, outcome, completed_at)
         values ($1, $2, now(), 1, 'schedule.publishDraft', $3, $4, $5, 'completed', now())`,
        [receiptId, tenantId, idempotencyKey, payloadDigest, actorAccount],
      );

      const dispatchItemCols = [
        'id', 'tenant_id', 'dispatch_order_id', 'production_order_id', 'order_no', 'product_code',
        'process_code', 'process_name', 'planned_qty', 'uom', 'assignee_employee_id', 'status', 'note',
      ];
      const dispatchEventCols = [
        'tenant_id', 'dispatch_item_id', 'action', 'from_employee_id', 'to_employee_id', 'by_employee_id', 'reason', 'created_at',
      ];
      const assignmentCols = [
        'id', 'tenant_id', 'created_at', 'updated_at', 'row_version', 'schedule_revision_id', 'work_operation_id',
        'equipment_id', 'team_id', 'starts_at', 'ends_at', 'planned_qty', 'uom_id', 'status',
      ];
      const dispatchOrders: Array<{
        date: string; dispatchOrderId: string; dispatchNo: string;
        itemCount: number; assignmentCount: number; skippedWorkOperation: number;
      }> = [];
      let dispatchItemCount = 0;
      let dispatchEventCount = 0;
      let assignmentCount = 0;
      let skippedWorkOps = 0;

      for (const d of planDates) {
        const rows = byDate.get(d) ?? [];
        const seqRes = await client.query<{ n: string }>(
          `select coalesce(max(substring(dispatch_no from '[0-9]+$')::int), 0)::text as n
             from dispatch_order where tenant_id = $1 and dispatch_date = $2::date`,
          [tenantId, d],
        );
        const dispatchNo = `PG-${d.replace(/-/g, '')}-${String(Number(seqRes.rows[0]?.n ?? 0) + 1).padStart(3, '0')}`;
        const orderId = randomUUID();
        await client.query(
          `insert into dispatch_order
             (id, tenant_id, dispatch_no, dispatch_date, team_id, shift_id, dispatched_by_employee_id, status, note, created_at, updated_at, row_version)
           values ($1, $2, $3, $4::date, null, null, $5::uuid, 'issued', $6, now(), now(), 1)`,
          [orderId, tenantId, dispatchNo, d, operator.employeeId,
            `排程草案 ${id} 发布（操作人取服务端会话：${operator.name}${operator.code ? `/${operator.code}` : ''}）`],
        );
        const itemRows: unknown[][] = [];
        const eventRows: unknown[][] = [];
        const assignRows: unknown[][] = [];
        for (const r of rows) {
          const emp = empMap.get(r.employeeId)!;
          const po = r.orderNo ? poByNo.get(r.orderNo) : undefined;
          const wo = r.orderNo ? woByOrder.get(r.orderNo) : undefined;
          const itemId = randomUUID();
          const win = assignmentWindow(d, r.start, r.end);
          itemRows.push([
            itemId, tenantId, orderId, po?.id ?? null, r.orderNo || null, null,
            r.opCode || 'OP', r.opName || null, r.qty, null, emp.id, 'pending',
            `草案 ${id} · ${r.assignmentKey}`,
          ]);
          eventRows.push([
            tenantId, itemId, 'issued', null, emp.id, operator.employeeId,
            `排程草案 ${id} 发布：${d} ${dispatchNo}${r.opName ? ` · ${r.opName}` : ''}`,
            win.startsAt.toISOString(),
          ]);
          if (wo) {
            assignRows.push([
              randomUUID(), tenantId, nowIso, nowIso, 1, revisionId, wo.id, null,
              r.teamCode ? (teamByCode.get(r.teamCode) ?? null) : null,
              win.startsAt.toISOString(), win.endsAt.toISOString(), r.qty, wo.uom_id, 'dispatched',
            ]);
          }
        }
        await insertMany(client, 'dispatch_item', dispatchItemCols, itemRows);
        await insertMany(client, 'dispatch_event', dispatchEventCols, eventRows);
        await insertMany(client, 'schedule_assignment', assignmentCols, assignRows);
        dispatchItemCount += itemRows.length;
        dispatchEventCount += eventRows.length;
        assignmentCount += assignRows.length;
        const skipped = rows.length - assignRows.length;
        skippedWorkOps += skipped;
        dispatchOrders.push({
          date: d, dispatchOrderId: orderId, dispatchNo,
          itemCount: itemRows.length, assignmentCount: assignRows.length, skippedWorkOperation: skipped,
        });
      }

      // schedule_revision draft → published：经 B07 事件服务 CAS + business_state_event(_data)（复用本命令回执）
      const eventRes = await writeStateTransitionInTx(client, {
        tenantId, subjectKind: 'schedule_revision', objectId: revisionId,
        docType: 'schedule_revision', docNo: `SR-${planDates[0].replace(/-/g, '')}-${String(revisionNo).padStart(3, '0')}`,
        fromState: 'draft', toState: 'published', actorId: actorAccount,
        reason: `排程草案 ${id} 发布：派工单 ${dispatchOrders.map((x) => x.dispatchNo).join('、')}，任务 ${dispatchItemCount} 条，资源预约 ${assignmentCount} 条`,
        receiptId,
      });

      // schedulePlanRelease 仅作读模型快照（排程台/AI 读）；覆盖前归档原正式排期
      for (const d of planDates) {
        const plan = ((cur.doc.mergedPlans && cur.doc.mergedPlans[d]) || cur.doc.mergedPlan) as Record<string, any>;
        const prev = await store.get<Record<string, any>>(KIND_SCHEDULE_PLAN_RELEASE, d);
        if (prev) {
          const prevAt = String(prev.doc?.release?.publishedAt ?? prev.doc?.generatedAt ?? '');
          const archKey = `${d}@${prevAt.replace(/[^0-9A-Za-z]/g, '') || prev.version}`;
          if (!(await store.has(KIND_SCHEDULE_PLAN_RELEASE_ARCHIVE, archKey))) {
            await store.insert(KIND_SCHEDULE_PLAN_RELEASE_ARCHIVE, archKey, {
              ...prev.doc, archivedAt: nowIso, archiveReason: 'republished',
            });
          }
        }
        const order = dispatchOrders.find((x) => x.date === d)!;
        const release = {
          date: d, draftId: id, draftTitle: str(cur.doc.title) ?? '',
          publishedAt: nowIso, publishedBy: operator.name, publishedByCode: operator.code, note,
          operatorEmployeeId: operator.employeeId, operatorSource: operator.source,
          dispatchOrderId: order.dispatchOrderId, dispatchNo: order.dispatchNo,
          scheduleRevisionId: revisionId, scheduleRevisionNo: revisionNo, receiptId,
        };
        await store.put(KIND_SCHEDULE_PLAN_RELEASE, d, { ...plan, date: d, release });
      }

      // CAS approved→dispatched（records_data 草案业务版本）；失败 → 整体回滚
      const events = Array.isArray(cur.doc.events) ? cur.doc.events : [];
      const versionAfter = String(Number(versionBefore) + 1);
      const up = await store.patch<Record<string, unknown>>(KIND_SCHEDULE_DRAFT, id, versionBefore, (d0) => ({
        ...d0,
        status: 'dispatched',
        version: versionAfter,
        updatedAt: nowIso,
        published: {
          at: nowIso, by: operator.name, byCode: operator.code, dates: planDates, note,
          operatorEmployeeId: operator.employeeId, operatorSource: operator.source,
          dispatchOrders, scheduleRevisionId: revisionId, scheduleRevisionNo: revisionNo,
          receiptId, assignmentCount, dispatchItemCount, dispatchEventCount, skippedWorkOps,
        },
        events: [...events, {
          at: nowIso, type: EVENT_TYPE.dispatched, by: operator.name, byCode: operator.code, note,
          dates: planDates, receiptId, dispatchOrders, scheduleRevisionId: revisionId,
        }],
      }));
      if (!up) throw pageFail('E_VERSION_CONFLICT', '并发修改，请重试', 409);

      await client.query('commit');
      return {
        ok: true, id, status: 'dispatched', previousStatus: 'approved',
        publishedDates: planDates, publishedAt: nowIso,
        publishedBy: operator.name, publishedByCode: operator.code,
        operatorSource: operator.source, operatorEmployeeId: operator.employeeId,
        taskCount: dispatchItemCount, dispatchItemCount, dispatchEventCount,
        assignmentCount, skippedWorkOps, dispatchOrders,
        scheduleRevisionId: revisionId, scheduleRevisionNo: revisionNo,
        receiptId, eventId: eventRes.eventId,
      };
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  return routes;
}
