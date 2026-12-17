/**
 * task-ontology.ts —— 协同任务本体（B01 · Q2 T1）
 *
 * 把 records_data kind=collaborationTask 从「只有 title/fromRole/toRole/note」
 * 扩成六要素任务本体，并补齐事件与回执：
 *   · 发起：fromRole/fromEmployeeId + 来源单据三件（sourceKind/sourceId/sourceVersion）
 *     —— 来源必须真实存在且版本一致（CAS 式），否则 400；
 *   · 承接：toRole + toEmployeeId（空 = 岗位池，非空 = 定向）；认领 claim 与承接 accept
 *     分两事件写；
 *   · 时限：dueAt 可空 + dueSource（manual/sla/source_field）——不设默认值，不编 48 小时；
 *   · 独立批准硬约束：independentApproval=true 的任务，承接/认领/关闭都不能是发起人本人；
 *   · 证据：每次迁移在 collaboration_event 追加 1 行 + command_receipt 1 行（同事务）。
 *
 * 约束（与仓库既有口径一致）：
 *   ① 租户只从请求上下文（ALS）取；
 *   ② 事务内写三处（records_data / collaboration_event / command_receipt）要么全成要么全滚；
 *   ③ 业务版本在 doc.version，HTTP 层用 PATCH 推进；done 不可改；
 *   ④ command_receipt.actor_id 外键指向 user_account(tenant_id,id)，按
 *      user_account.login_name = employee.code 解析；无账号的员工回退到租户内最早账号
 *      （事件表 actor 仍记真实员工 id，evidence 已登记该口径）。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createJsonStore, type Queryable } from '../db/json-store.js';
import { currentTenantId } from '../http/request-context.js';
import { pageFail, str } from '../page/page-support.js';
import { assertSourcePrecondition } from './pending-sources.js';

export const KIND_COLLABORATION = 'collaborationTask';
export const COLLAB_TASK_STATUSES = ['pending', 'in_progress', 'blocked', 'done'] as const;
export type CollabTaskStatus = (typeof COLLAB_TASK_STATUSES)[number];
export const DUE_SOURCES = ['manual', 'sla', 'source_field'] as const;

export const CMD_CREATE = 'collaboration.task.create';
export const CMD_CLAIM = 'collaboration.task.claim';
export const CMD_ACCEPT = 'collaboration.task.accept';
export const CMD_STATUS = 'collaboration.task.status';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Json = Record<string, unknown>;

function requireStr(b: Json, name: string): string {
  const v = str(b[name]);
  if (!v) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return v;
}

function isTrue(v: unknown): boolean {
  return v === true || v === 'true';
}

/** 把任务 doc 投影成对外形状（列表与创建/PATCH 返回共用）。 */
export function projectCollaborationTask(key: string, doc: Json): Json {
  return {
    id: key,
    title: String(doc.title ?? ''),
    fromRole: String(doc.fromRole ?? ''),
    toRole: String(doc.toRole ?? ''),
    status: String(doc.status ?? 'pending'),
    note: String(doc.note ?? ''),
    sourceKind: doc.sourceKind ? String(doc.sourceKind) : null,
    sourceId: doc.sourceId ? String(doc.sourceId) : null,
    sourceVersion: doc.sourceVersion ? String(doc.sourceVersion) : null,
    fromEmployeeId: doc.fromEmployeeId ? String(doc.fromEmployeeId) : null,
    toEmployeeId: doc.toEmployeeId ? String(doc.toEmployeeId) : null,
    dueAt: doc.dueAt ? String(doc.dueAt) : null,
    dueSource: doc.dueSource ? String(doc.dueSource) : null,
    independentApproval: doc.independentApproval === true,
    claimedBy: doc.claimedBy ? String(doc.claimedBy) : null,
    claimedAt: doc.claimedAt ? String(doc.claimedAt) : null,
    acceptedAt: doc.acceptedAt ? String(doc.acceptedAt) : null,
    createdAt: String(doc.createdAt ?? ''),
    updatedAt: String(doc.updatedAt ?? ''),
  };
}

async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (error) {
    try { await client.query('rollback'); } catch { /* 回滚失败不掩盖原错 */ }
    throw error;
  } finally {
    client.release();
  }
}

export async function assertActiveEmployee(
  client: Queryable,
  tenantId: string,
  employeeId: string,
  label: string,
): Promise<{ id: string; name: string }> {
  if (!UUID_RE.test(employeeId)) {
    throw pageFail('INVALID_EMPLOYEE', `${label} 不是有效的员工标识：${employeeId}`, 400);
  }
  const r = await client.query<{ id: string; name: string; status: string; left_on: string | null }>(
    `select id, name, status, left_on::text as left_on
       from employee
      where tenant_id = $1 and id = $2`,
    [tenantId, employeeId],
  );
  const e = r.rows[0];
  if (!e) throw pageFail('EMPLOYEE_NOT_FOUND', `员工不存在：${employeeId}`, 400);
  if (e.status !== 'active' || e.left_on) {
    throw pageFail('EMPLOYEE_INACTIVE', `员工不在职：${label}=${employeeId}`, 400);
  }
  return e;
}

/**
 * 回执 actor_id 外键指向 user_account(tenant_id,id)。
 * 真实映射：user_account.login_name = employee.code；无账号时回退租户内最早账号（service account）。
 */
export async function resolveActorAccount(
  client: Queryable,
  tenantId: string,
  employeeId: string,
): Promise<string> {
  const mapped = await client.query<{ id: string }>(
    `select u.id::text as id
       from user_account u
       join employee e
         on e.tenant_id = u.tenant_id and e.code = u.login_name
      where e.tenant_id = $1 and e.id = $2
      limit 1`,
    [tenantId, employeeId],
  );
  if (mapped.rows[0]) return mapped.rows[0].id;
  const fallback = await client.query<{ id: string }>(
    `select id::text as id from user_account where tenant_id = $1 order by created_at asc limit 1`,
    [tenantId],
  );
  if (fallback.rows[0]) return fallback.rows[0].id;
  throw pageFail('ACTOR_ACCOUNT_MISSING', '租户内没有可用的系统账号，无法写命令回执', 409);
}

interface EventWrite {
  tenantId: string;
  taskId: string;
  sequenceNo: number;
  fromStatus: string | null;
  toStatus: string;
  actorEmployeeId: string;
  commandCode: string;
  idempotencyKey: string;
  payload: Json;
}

/** 同事务写 command_receipt + collaboration_event（证据链：事件行 → 回执行）。 */
async function appendEventAndReceipt(
  client: PoolClient,
  p: EventWrite,
): Promise<{ receiptId: string; occurredAt: string }> {
  const accountId = await resolveActorAccount(client, p.tenantId, p.actorEmployeeId);
  const receiptId = randomUUID();
  const digest = createHash('sha256').update(JSON.stringify(p.payload)).digest('hex');
  await client.query(
    `insert into command_receipt
       (id, tenant_id, created_at, row_version, command_code, idempotency_key,
        payload_digest, actor_id, outcome, completed_at)
     values ($1, $2, now(), 1, $3, $4, $5, $6, 'posted', now())`,
    [receiptId, p.tenantId, p.commandCode, p.idempotencyKey.slice(0, 128), digest, accountId],
  );
  const occurredAt = new Date().toISOString();
  await client.query(
    `insert into collaboration_event
       (tenant_id, task_id, sequence_no, from_status, to_status, actor,
        command_code, receipt_id, occurred_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [p.tenantId, p.taskId, p.sequenceNo, p.fromStatus, p.toStatus, p.actorEmployeeId,
      p.commandCode, receiptId, occurredAt],
  );
  return { receiptId, occurredAt };
}

async function nextSequence(client: PoolClient, tenantId: string, taskId: string): Promise<number> {
  const r = await client.query<{ m: string }>(
    `select coalesce(max(sequence_no), 0)::text as m
       from collaboration_event where tenant_id = $1 and task_id = $2`,
    [tenantId, taskId],
  );
  return Number(r.rows[0]?.m ?? 0) + 1;
}

/** 创建协同任务：校验来源 + 发起员工 + 时限口径 + 独立批准约束，写任务/事件/回执同事务。 */
export async function createCollaborationTask(pool: Pool, body: Json): Promise<Json> {
  const tenantId = currentTenantId();
  const title = requireStr(body, 'title');
  const fromRole = requireStr(body, 'fromRole');
  const toRole = requireStr(body, 'toRole');
  if (fromRole === toRole) throw pageFail('SAME_ROLE', '发起角色与接收角色不能相同', 400);

  const sourceKind = requireStr(body, 'sourceKind');
  const sourceId = requireStr(body, 'sourceId');
  const sourceVersion = requireStr(body, 'sourceVersion');
  const fromEmployeeId = requireStr(body, 'fromEmployeeId');
  const toEmployeeId = str(body.toEmployeeId) ?? null;
  const independentApproval = isTrue(body.independentApproval);

  const dueAt = str(body.dueAt) ?? null;
  const dueSourceInput = str(body.dueSource) ?? null;
  if (dueAt !== null) {
    if (!dueSourceInput || !(DUE_SOURCES as readonly string[]).includes(dueSourceInput)) {
      throw pageFail('INVALID_DUE_SOURCE', `填写 dueAt 时 dueSource 必须是 ${DUE_SOURCES.join('/')} 之一（不设默认值）`, 400);
    }
    if (Number.isNaN(Date.parse(dueAt))) {
      throw pageFail('INVALID_DUE_AT', `dueAt 不是合法时间：${dueAt}`, 400);
    }
  } else if (dueSourceInput !== null) {
    throw pageFail('DUE_SOURCE_WITHOUT_DUE_AT', '未填 dueAt 时不能单独填 dueSource（时限不设默认值）', 400);
  }

  return withTx(pool, async (client) => {
    const store = createJsonStore({ db: client, tenantId, now: () => new Date() });
    const idem = str(body.idempotencyKey);
    const key = idem ? `idem:${idem}` : `COL-${Date.now()}-${randomUUID().slice(0, 8)}`;
    if (idem) {
      const existing = await store.get<Json>(KIND_COLLABORATION, key);
      if (existing) {
        return {
          id: key,
          status: String(existing.doc.status ?? 'pending'),
          replayed: true,
          task: projectCollaborationTask(key, existing.doc),
        };
      }
    }

    // 来源必须真实存在且版本一致（CAS 式；来源版本取 doc.version，缺省退回行版本）
    let currentVersion: string;
    if (sourceKind === 'material_requisition') {
      // B02：新库正式表来源（物料需求申请）—— 不在 records_data；版本取行版本 row_version
      const src = await client.query<{ v: string | number }>(
        `select coalesce(row_version, 1) v from material_requisition
          where tenant_id = $1 and id::text = $2`,
        [tenantId, sourceId],
      );
      if (src.rows.length === 0) {
        throw pageFail('SOURCE_NOT_FOUND', `来源单据不存在：${sourceKind}/${sourceId}`, 400);
      }
      currentVersion = String(src.rows[0].v ?? '1');
    } else {
      const src = await client.query<{ doc: Json | null; version: string | number }>(
        `select doc, version from records_data where tenant_id = $1 and kind = $2 and key = $3`,
        [tenantId, sourceKind, sourceId],
      );
      if (src.rows.length === 0) {
        throw pageFail('SOURCE_NOT_FOUND', `来源单据不存在：${sourceKind}/${sourceId}`, 400);
      }
      const srcRow = src.rows[0];
      currentVersion = String(srcRow.doc?.version ?? srcRow.version ?? '1');
    }
    if (currentVersion !== sourceVersion) {
      throw pageFail('SOURCE_VERSION_MISMATCH', `来源单据版本已变化（当前 ${currentVersion}，提交 ${sourceVersion}）`, 400);
    }

    // B02：创建端点内嵌前置门（按来源类型检查；不满足 400 且不落任何任务行）
    await assertSourcePrecondition(client, tenantId, sourceKind, sourceId);

    await assertActiveEmployee(client, tenantId, fromEmployeeId, 'fromEmployeeId');
    if (toEmployeeId) await assertActiveEmployee(client, tenantId, toEmployeeId, 'toEmployeeId');
    if (independentApproval && toEmployeeId && toEmployeeId === fromEmployeeId) {
      throw pageFail('SAME_PERSON_APPROVAL', '独立批准类任务的承接人不能与发起人是同一人', 400);
    }

    const now = new Date().toISOString();
    const doc: Json = {
      title,
      fromRole,
      toRole,
      status: 'pending',
      note: str(body.note) ?? '',
      sourceKind,
      sourceId,
      sourceVersion,
      fromEmployeeId,
      toEmployeeId: toEmployeeId ?? null,
      dueAt,
      dueSource: dueAt !== null ? dueSourceInput : null,
      independentApproval,
      claimedBy: null,
      claimedAt: null,
      acceptedAt: null,
      createdAt: now,
      updatedAt: now,
      createdBy: tenantId,
      version: '1',
      history: [{ from: null, to: 'pending', action: 'create', at: now }],
    };
    await store.insert(KIND_COLLABORATION, key, doc);
    await appendEventAndReceipt(client, {
      tenantId,
      taskId: key,
      sequenceNo: 1,
      fromStatus: null,
      toStatus: 'pending',
      actorEmployeeId: fromEmployeeId,
      commandCode: CMD_CREATE,
      idempotencyKey: `${CMD_CREATE}:${key}`,
      payload: doc,
    });
    return { id: key, status: 'pending', replayed: false, task: projectCollaborationTask(key, doc) };
  });
}

/** PATCH 任务：action=claim / accept，或直接给 status 做状态迁移；每次迁移写事件 + 回执。 */
export async function patchCollaborationTask(pool: Pool, id: string, body: Json): Promise<Json> {
  const tenantId = currentTenantId();
  const action = str(body.action);
  const actorInput = str(body.actorEmployeeId);

  return withTx(pool, async (client) => {
    const curRes = await client.query<{ doc: Json; version: string | number }>(
      `select doc, version from records_data
        where tenant_id = $1 and kind = $2 and key = $3
        for update`,
      [tenantId, KIND_COLLABORATION, id],
    );
    if (curRes.rows.length === 0) {
      throw pageFail('NOT_FOUND', `协作任务 ${id} 不存在`, 404);
    }
    const cur = curRes.rows[0].doc;
    const fromStatus = String(cur.status ?? 'pending');
    const fromEmployeeId = String(cur.fromEmployeeId ?? '');
    const directedTo = cur.toEmployeeId ? String(cur.toEmployeeId) : null;
    const claimedBy = cur.claimedBy ? String(cur.claimedBy) : null;
    const independentApproval = cur.independentApproval === true;
    const versionNo = Number(cur.version ?? 1);
    const history = Array.isArray(cur.history) ? (cur.history as unknown[]) : [];

    const persist = async (
      nextDoc: Json,
      event: { fromS: string | null; toS: string; actor: string; cmd: string; idem: string },
    ): Promise<void> => {
      const now = new Date().toISOString();
      nextDoc.updatedAt = now;
      nextDoc.version = String(versionNo + 1);
      nextDoc.history = [...history, { from: event.fromS, to: event.toS, action: event.cmd, at: now }].slice(-30);
      await client.query(
        `update records_data
            set doc = $4::jsonb, version = version + 1, updated_at = now()
          where tenant_id = $1 and kind = $2 and key = $3`,
        [tenantId, KIND_COLLABORATION, id, JSON.stringify(nextDoc)],
      );
      await appendEventAndReceipt(client, {
        tenantId,
        taskId: id,
        sequenceNo: await nextSequence(client, tenantId, id),
        fromStatus: event.fromS,
        toStatus: event.toS,
        actorEmployeeId: event.actor,
        commandCode: event.cmd,
        idempotencyKey: event.idem,
        payload: nextDoc,
      });
    };

    // ── 认领（岗位池任务：先 claim 后 accept；首个 claim 生效）──
    if (action === 'claim') {
      if (!actorInput) throw pageFail('MISSING_FIELD', '缺少参数 actorEmployeeId', 400);
      await assertActiveEmployee(client, tenantId, actorInput, 'actorEmployeeId');
      if (fromStatus === 'done') throw pageFail('INVALID_TRANSITION', '已完成任务不可再改状态', 409);
      if (directedTo) throw pageFail('DIRECTED_TASK', '定向任务已指定承接人，无需岗位池认领', 409);
      if (independentApproval && actorInput === fromEmployeeId) {
        throw pageFail('SAME_PERSON_APPROVAL', '独立批准类任务不能由发起人本人认领', 400);
      }
      if (claimedBy && claimedBy !== actorInput) {
        throw pageFail('ALREADY_CLAIMED', `任务已被 ${claimedBy} 认领`, 409);
      }
      if (claimedBy === actorInput) {
        return { id, status: fromStatus, changed: false, replayed: true, task: projectCollaborationTask(id, cur) };
      }
      const nextStatus: CollabTaskStatus = fromStatus === 'pending' ? 'in_progress' : (fromStatus as CollabTaskStatus);
      const nextDoc: Json = { ...cur, status: nextStatus, claimedBy: actorInput, claimedAt: new Date().toISOString() };
      await persist(nextDoc, {
        fromS: fromStatus, toS: nextStatus, actor: actorInput,
        cmd: CMD_CLAIM, idem: `${CMD_CLAIM}:${id}:${actorInput}`,
      });
      return { id, status: nextStatus, changed: true, claimedBy: actorInput, task: projectCollaborationTask(id, nextDoc) };
    }

    // ── 承接（定向：承接人本人；岗位池：已认领人本人）──
    if (action === 'accept') {
      if (!actorInput) throw pageFail('MISSING_FIELD', '缺少参数 actorEmployeeId', 400);
      await assertActiveEmployee(client, tenantId, actorInput, 'actorEmployeeId');
      if (fromStatus === 'done') throw pageFail('INVALID_TRANSITION', '已完成任务不可再改状态', 409);
      if (independentApproval && actorInput === fromEmployeeId) {
        throw pageFail('SAME_PERSON_APPROVAL', '独立批准类任务不能由发起人本人承接', 400);
      }
      if (directedTo) {
        if (directedTo !== actorInput) {
          throw pageFail('NOT_ASSIGNEE', '任务定向给指定承接人，只有承接人本人可承接', 403);
        }
      } else if (claimedBy !== actorInput) {
        throw pageFail('NOT_CLAIMED', '岗位池任务须先认领再承接', 409);
      }
      if (cur.acceptedAt && directedTo === actorInput) {
        return { id, status: fromStatus, changed: false, replayed: true, task: projectCollaborationTask(id, cur) };
      }
      const acceptedAt = new Date().toISOString();
      const nextStatus: CollabTaskStatus = fromStatus === 'pending' ? 'in_progress' : (fromStatus as CollabTaskStatus);
      const nextDoc: Json = { ...cur, status: nextStatus, toEmployeeId: actorInput, acceptedAt };
      await persist(nextDoc, {
        fromS: fromStatus, toS: nextStatus, actor: actorInput,
        cmd: CMD_ACCEPT, idem: `${CMD_ACCEPT}:${id}:${actorInput}`,
      });
      return { id, status: nextStatus, changed: true, toEmployeeId: actorInput, task: projectCollaborationTask(id, nextDoc) };
    }

    // ── 状态迁移（原有 PATCH status 路径，补事件 + 回执 + 独立批准约束）──
    const to = requireStr(body, 'status');
    if (!(COLLAB_TASK_STATUSES as readonly string[]).includes(to)) {
      throw pageFail('INVALID_STATUS', `status 只能是 ${COLLAB_TASK_STATUSES.join('/')}，收到 ${to}`, 400);
    }
    if (fromStatus === to) return { id, status: to, changed: false, task: projectCollaborationTask(id, cur) };
    if (fromStatus === 'done') throw pageFail('INVALID_TRANSITION', '已完成任务不可再改状态', 409);
    const actor = actorInput ?? claimedBy ?? directedTo ?? fromEmployeeId;
    await assertActiveEmployee(client, tenantId, actor, 'actorEmployeeId');
    if (independentApproval && to === 'done' && actor === fromEmployeeId) {
      throw pageFail('SAME_PERSON_APPROVAL', '独立批准类任务不能由发起人本人关闭', 400);
    }
    const nextDoc: Json = { ...cur, status: to };
    await persist(nextDoc, {
      fromS: fromStatus, toS: to, actor,
      cmd: CMD_STATUS, idem: `${CMD_STATUS}:${id}:${randomUUID()}`,
    });
    return { id, status: to, from: fromStatus, changed: true, task: projectCollaborationTask(id, nextDoc) };
  });
}
