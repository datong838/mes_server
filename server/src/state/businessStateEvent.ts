/**
 * state/businessStateEvent.ts —— B07 状态机登记表与单据事件写入服务（生命周期方案 A）
 *
 * 来源方案：tasknet/专题-协同与任务链路设计-20261211/00-单据生命周期与事件状态机检查-20261216.md
 *   §五 方案 A 五步：① 状态机登记表（evidence/B07-状态机登记表.md，本文件代码侧登记 STATE_MACHINES 供服务校验）；
 *                   ② 迁移初始态 53 条保留不重做；③ 业务流转事件写入服务（本文件）；
 *                   ④ business_subject 单据级粒度（doc_type/doc_no，迁移 0021）；⑤ 真实命令接入（productionSource 批准/修订/发布）。
 *
 * 写入契约（全部同事务，失败整体回滚）：
 *   1) CAS：update <table> set <statusColumn> = to where tenant_id=$1 and id=$2 and <statusColumn> = from；
 *      影响 0 行 → STATE_CAS_CONFLICT 409（拒绝，不写事件）。
 *   2) 主体：business_subject 按 (tenant_id, subject_kind, object_id) 查或建，单据级主体带 doc_type/doc_no；
 *      锁定主体行后取 sequence_no = max+1。
 *   3) 事件：business_state_event(subject_id, sequence_no) + business_state_event_data
 *      (from_state/to_state/actor_id/occurred_at/reason/receipt_id) 同 id、同 created_at；
 *      receipt_id 必填，且须为租户内既存 command_receipt（外键真实存在）——缺 receiptId → RECEIPT_REQUIRED 400。
 *   4) 命令回执：独立入口 transitionBusinessState 同事务先写 command_receipt（command_code + idempotency_key
 *      唯一），再 CAS + 写事件；CAS 冲突/回执冲突整体回滚（不留孤立回执）。
 *      同幂等键同摘要重放返回原回执与事件（replayed=true）；同键异摘要 → IDEMPOTENCY_CONFLICT 409。
 *
 * 与 B06 的关系：B06 发布命令已在同事务写 command_receipt（command_code=production.releaseOrder），
 * 这里用 writeStateTransitionInTx 复用该回执写 approved→released 事件；批准/修订各自补写
 * production.approveSource / production.reviseSource 回执后再写事件。
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { pageFail } from '../page/page-support.js';

type Db = Pool | PoolClient;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENT_RE = /^[a-z][a-z0-9_]{0,63}$/;

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function str(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t ? t : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

/** 登记表（代码侧校验用；完整值域/承载体/初始态见 evidence/B07-状态机登记表.md）。 */
export interface StateMachineSpec {
  /** 主体 kind，与 business_subject.subject_kind 同值（表名，符合 ^[a-z][a-z0-9_]{0,63}$）。 */
  subjectKind: string;
  /** 单据类型（写入 business_subject.doc_type）。 */
  docType: string;
  /** 承载体表名与状态列。 */
  table: string;
  statusColumn: string;
  /** 契约初始态（迁移快照观察值，仅登记，不重派历史）。 */
  initial: string;
  /** 合法值域（PG CHECK 原文；无 CHECK 的 4 表按登记表补 NOT VALID CHECK）。 */
  states: readonly string[];
  /** 允许的流转边；未配置的载体只核 from/to 在值域内且 from≠to。 */
  transitions?: Readonly<Record<string, readonly string[]>>;
  note?: string;
}

export const STATE_MACHINES: readonly StateMachineSpec[] = [
  {
    subjectKind: 'sales_order', docType: 'sales_order', table: 'sales_order', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'confirmed', 'released', 'closed', 'cancelled'],
  },
  {
    subjectKind: 'sales_order_line', docType: 'sales_order_line', table: 'sales_order_line', statusColumn: 'status',
    initial: 'open', states: ['open', 'closed', 'cancelled'],
  },
  {
    subjectKind: 'production_order', docType: 'production_order', table: 'production_order', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'released', 'running', 'paused', 'completed', 'closed', 'cancelled'],
  },
  {
    subjectKind: 'work_operation', docType: 'work_operation', table: 'work_operation', statusColumn: 'status',
    initial: 'ready', states: ['ready', 'scheduled', 'running', 'paused', 'completed', 'cancelled'],
  },
  {
    subjectKind: 'production_report', docType: 'production_report', table: 'production_report', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'posted', 'reversed'],
  },
  {
    subjectKind: 'delivery', docType: 'delivery', table: 'delivery', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'picked', 'shipped', 'received', 'reversed'],
  },
  {
    subjectKind: 'goods_receipt', docType: 'goods_receipt', table: 'goods_receipt', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'inspected', 'posted', 'reversed'],
  },
  {
    subjectKind: 'purchase_order', docType: 'purchase_order', table: 'purchase_order', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'approved', 'sent', 'part_received', 'received', 'closed', 'cancelled'],
    note: '迁移实测 4,069 条 approved（老库 cgzt=01 证据）+ 1 条 draft 锚点。',
  },
  {
    subjectKind: 'purchase_request', docType: 'purchase_request', table: 'purchase_request', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'submitted', 'approved', 'closed', 'cancelled'],
  },
  {
    subjectKind: 'subcontract_order', docType: 'subcontract_order', table: 'subcontract_order', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'approved', 'sent', 'part_received', 'received', 'closed'],
  },
  {
    subjectKind: 'inspection', docType: 'inspection', table: 'inspection', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'submitted', 'reviewed', 'cancelled'],
    note: '另有 decision（pending/accepted/hold/rejected）次级状态，不属 status 值域。',
  },
  {
    subjectKind: 'schedule_revision', docType: 'schedule_revision', table: 'schedule_revision', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'published', 'superseded'],
    note: '与 records_data.scheduleDraft 四态（draft/reviewing/approved/dispatched，源码 PLAN_STATUS）双轨，各自归属。',
  },
  {
    subjectKind: 'maintenance_order', docType: 'maintenance_order', table: 'maintenance_order', statusColumn: 'status',
    initial: 'open', states: ['open', 'assigned', 'repairing', 'completed', 'closed'],
  },
  {
    subjectKind: 'material_requisition', docType: 'material_requisition', table: 'material_requisition', statusColumn: 'status',
    initial: 'pending', states: ['pending', 'approved', 'rejected', 'issued', 'purchasing', 'mixed'],
    note: '聚合枚举（mixed 由头行组成推导）；原无 CHECK，0021 补 NOT VALID CHECK。',
  },
  {
    subjectKind: 'material_requisition_line', docType: 'material_requisition_line', table: 'material_requisition_line', statusColumn: 'status',
    initial: 'pending', states: ['pending', 'approved', 'rejected', 'issued', 'purchasing'],
    note: '原无 CHECK，0021 补 NOT VALID CHECK。',
  },
  {
    subjectKind: 'legal_entity', docType: 'legal_entity', table: 'legal_entity', statusColumn: 'status',
    initial: 'active', states: ['active', 'inactive'],
    note: '原无 CHECK，0021 补 NOT VALID CHECK。',
  },
  {
    subjectKind: 'supplier_agreement_revision', docType: 'supplier_agreement_revision', table: 'supplier_agreement_revision', statusColumn: 'status',
    initial: 'draft', states: ['draft', 'published', 'revoked', 'superseded'],
    note: '原无 CHECK，0021 补 NOT VALID CHECK；现存 1 行锚点值 LEGACY_DEFAULT_… 保留不改（D-88 另处置）。',
  },
  {
    subjectKind: 'production_source_draft', docType: 'production_source_draft', table: 'production_source_draft', statusColumn: 'state',
    initial: 'draft', states: ['draft', 'approved', 'released', 'cancelled'],
    transitions: {
      draft: ['approved', 'cancelled'],
      approved: ['released', 'draft', 'cancelled'],
      released: [],
      cancelled: [],
    },
    note: 'B07 真实接入载体：新建=draft（初始态），修订 approved→draft，独立批准 draft→approved，整单发布 approved→released。',
  },
];

const BY_KIND = new Map<string, StateMachineSpec>(STATE_MACHINES.map((s) => [s.subjectKind, s]));

export function getStateMachine(subjectKind: string): StateMachineSpec | undefined {
  return BY_KIND.get(subjectKind);
}

export function listStateMachines(): readonly StateMachineSpec[] {
  return STATE_MACHINES;
}

/** 校验流转是否在登记表值域/边内；不在则 STATE_TRANSITION_INVALID 400。 */
export function assertStateTransition(spec: StateMachineSpec, fromState: string, toState: string): void {
  if (!spec.states.includes(fromState)) {
    throw pageFail('STATE_UNKNOWN', `${spec.subjectKind} 当前状态 ${fromState} 不在登记表值域（${spec.states.join('/')}）`, 400);
  }
  if (!spec.states.includes(toState)) {
    throw pageFail('STATE_UNKNOWN', `${spec.subjectKind} 目标状态 ${toState} 不在登记表值域（${spec.states.join('/')}）`, 400);
  }
  if (fromState === toState) {
    throw pageFail('STATE_TRANSITION_INVALID', `${spec.subjectKind} 状态未变化（${fromState}），不写流转事件`, 400);
  }
  if (spec.transitions && !(spec.transitions[fromState] ?? []).includes(toState)) {
    throw pageFail(
      'STATE_TRANSITION_INVALID',
      `${spec.subjectKind} 不允许 ${fromState} → ${toState}（允许：${(spec.transitions[fromState] ?? []).join('/') || '无'}）`,
      400,
    );
  }
}

export interface StateTransitionInput {
  tenantId: string;
  subjectKind: string;
  objectId: string;
  docType?: string | null;
  docNo?: string | null;
  /** 承载体表/状态列可覆盖（默认取登记表；必须为合法小写标识符）。 */
  table?: string;
  statusColumn?: string;
  fromState: string;
  toState: string;
  /** business_state_event_data.actor_id 外键指向 user_account(tenant_id,id)。 */
  actorId: string;
  reason?: string | null;
  /** 必填：租户内既存 command_receipt.id。 */
  receiptId: string;
  occurredAt?: string | Date | null;
}

export interface StateTransitionResult {
  subjectId: string;
  eventId: string;
  receiptId: string;
  sequenceNo: number;
  fromState: string;
  toState: string;
  occurredAt: string;
}

async function resolveSubjectInTx(
  client: PoolClient,
  p: { tenantId: string; subjectKind: string; objectId: string; docType: string; docNo: string | null },
): Promise<string> {
  const existing = await client.query<{ id: string }>(
    `select id::text as id from business_subject
      where tenant_id = $1 and subject_kind = $2 and object_id = $3 for update`,
    [p.tenantId, p.subjectKind, p.objectId],
  );
  if (existing.rows[0]) {
    const id = existing.rows[0].id;
    await client.query(
      `update business_subject
          set doc_type = coalesce(doc_type, $3), doc_no = coalesce(doc_no, $4)
        where tenant_id = $1 and id = $2`,
      [p.tenantId, id, p.docType, p.docNo],
    );
    return id;
  }
  const id = randomUUID();
  await client.query(
    `insert into business_subject (id, tenant_id, created_at, row_version, subject_kind, object_id, doc_type, doc_no)
     values ($1, $2, now(), 1, $3, $4, $5, $6)`,
    [id, p.tenantId, p.subjectKind, p.objectId, p.docType, p.docNo],
  );
  return id;
}

/**
 * 同事务写入一次状态流转事件（调用方负责 begin/commit/rollback，且已持有目标行锁或接受 CAS 竞争）。
 * 顺序：校验登记表与回执 → CAS 改状态（失败 409）→ 建/取主体 → 取 sequence_no → 插事件 + 事件数据。
 * 任意一步抛错都会让调用方事务回滚；本函数不吞错、不自行提交。
 */
export async function writeStateTransitionInTx(
  client: PoolClient,
  input: StateTransitionInput,
): Promise<StateTransitionResult> {
  const tenantId = str(input.tenantId);
  const subjectKind = str(input.subjectKind);
  const objectId = str(input.objectId);
  const fromState = str(input.fromState);
  const toState = str(input.toState);
  const actorId = str(input.actorId);
  const receiptId = str(input.receiptId);
  if (!tenantId || !UUID_RE.test(tenantId)) throw pageFail('INVALID_FIELD', 'tenantId 非法', 400);
  if (!subjectKind) throw pageFail('INVALID_FIELD', 'subjectKind 必填', 400);
  if (!objectId || !UUID_RE.test(objectId)) throw pageFail('INVALID_FIELD', 'objectId 须为 UUID', 400);
  if (!fromState) throw pageFail('INVALID_FIELD', 'fromState 必填（流转事件不允许空 from_state）', 400);
  if (!toState) throw pageFail('INVALID_FIELD', 'toState 必填', 400);
  if (!actorId || !UUID_RE.test(actorId)) throw pageFail('INVALID_FIELD', 'actorId 须为 user_account UUID', 400);
  if (!receiptId) throw pageFail('RECEIPT_REQUIRED', '状态流转事件必须绑定 command_receipt（receiptId 必填）', 400);
  if (!UUID_RE.test(receiptId)) throw pageFail('INVALID_FIELD', 'receiptId 须为 UUID', 400);

  const spec = getStateMachine(subjectKind);
  if (!spec) throw pageFail('STATE_MACHINE_UNKNOWN', `主体类型 ${subjectKind} 未在状态机登记表登记`, 400);
  const table = str(input.table) ?? spec.table;
  const statusColumn = str(input.statusColumn) ?? spec.statusColumn;
  if (!IDENT_RE.test(table) || !IDENT_RE.test(statusColumn)) {
    throw pageFail('INVALID_FIELD', '承载体表名/状态列须为合法小写标识符', 400);
  }
  assertStateTransition(spec, fromState, toState);

  const receipt = await client.query<{ id: string; actor_id: string }>(
    `select id::text as id, actor_id::text as actor_id from command_receipt where tenant_id = $1 and id = $2`,
    [tenantId, receiptId],
  );
  if (!receipt.rows[0]) {
    throw pageFail('RECEIPT_NOT_FOUND', `状态流转事件绑定的回执不存在：${receiptId}`, 400);
  }

  // CAS：只有当前状态仍等于 from_state 才改；影响 0 行 = 并发/状态已变 → 拒绝且不写事件
  const upd = await client.query<{ id: string }>(
    `update ${table} set ${statusColumn} = $3
      where tenant_id = $1 and id = $2 and ${statusColumn} = $4
      returning id::text as id`,
    [tenantId, objectId, toState, fromState],
  );
  if (!upd.rows[0]) {
    const cur = await client.query<Record<string, unknown>>(
      `select ${statusColumn} as state from ${table} where tenant_id = $1 and id = $2`,
      [tenantId, objectId],
    );
    const actual = cur.rows[0] ? String(cur.rows[0].state ?? 'null') : '不存在';
    throw pageFail(
      'STATE_CAS_CONFLICT',
      `${subjectKind} ${objectId} 状态已变化：期望 ${fromState}，实际 ${actual}；CAS 失败，未写流转事件`,
      409,
    );
  }

  const docType = str(input.docType) ?? spec.docType;
  const docNo = str(input.docNo);
  const subjectId = await resolveSubjectInTx(client, { tenantId, subjectKind, objectId, docType, docNo });

  const seqRow = await client.query<{ next: string }>(
    `select (coalesce(max(sequence_no), 0) + 1)::text as next
       from business_state_event where tenant_id = $1 and subject_id = $2`,
    [tenantId, subjectId],
  );
  const sequenceNo = Number(seqRow.rows[0]?.next ?? '1');
  if (!Number.isInteger(sequenceNo) || sequenceNo < 1) throw pageFail('EVENT_SEQUENCE_INVALID', '事件序号非法', 409);

  const occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date();
  if (Number.isNaN(occurredAt.getTime())) throw pageFail('INVALID_FIELD', 'occurredAt 非法时刻', 400);
  const occurredIso = occurredAt.toISOString();
  const eventId = randomUUID();
  const reason = str(input.reason);

  await client.query(
    `insert into business_state_event (id, tenant_id, created_at, subject_id, sequence_no)
     values ($1, $2, $3::timestamptz, $4, $5)`,
    [eventId, tenantId, occurredIso, subjectId, sequenceNo],
  );
  await client.query(
    `insert into business_state_event_data
       (id, tenant_id, created_at, row_version, subject_id, sequence_no, from_state, to_state,
        actor_id, occurred_at, reason, receipt_id)
     values ($1, $2, $3::timestamptz, 1, $4, $5, $6, $7, $8, $3::timestamptz, $9, $10)`,
    [eventId, tenantId, occurredIso, subjectId, sequenceNo, fromState, toState, actorId, reason, receiptId],
  );

  return {
    subjectId, eventId, receiptId, sequenceNo, fromState, toState, occurredAt: occurredIso,
  };
}

export interface TransitionCommandInput {
  tenantId: string;
  subjectKind: string;
  objectId: string;
  docType?: string | null;
  docNo?: string | null;
  fromState: string;
  toState: string;
  /** 回执 actor_id（user_account.id） */
  actorId: string;
  reason?: string | null;
  /** 命令与幂等键（command_receipt 唯一约束 tenant_id+command_code+idempotency_key）。 */
  commandCode: string;
  idempotencyKey: string;
  /** 摘要缺省按 {subjectKind,objectId,fromState,toState,reason} 计算。 */
  payloadDigest?: string;
  outcome?: string;
}

export interface TransitionCommandResult extends StateTransitionResult {
  replayed: boolean;
  commandCode: string;
  idempotencyKey: string;
}

/**
 * 独立命令入口：同事务写 command_receipt → CAS 改状态 → 写事件。CAS 失败/任一步失败整体回滚，
 * 不留孤立回执；同命令+同幂等键+同摘要重放返回原结果（不重复改状态/不重复写事件）。
 */
export async function transitionBusinessState(
  pool: Pool,
  input: TransitionCommandInput,
): Promise<TransitionCommandResult> {
  const tenantId = str(input.tenantId);
  const commandCode = str(input.commandCode);
  const idempotencyKey = str(input.idempotencyKey);
  const subjectKind = str(input.subjectKind);
  const objectId = str(input.objectId);
  const fromState = str(input.fromState);
  const toState = str(input.toState);
  const actorId = str(input.actorId);
  if (!tenantId || !UUID_RE.test(tenantId)) throw pageFail('INVALID_FIELD', 'tenantId 非法', 400);
  if (!commandCode) throw pageFail('INVALID_FIELD', 'commandCode 必填', 400);
  if (!idempotencyKey) throw pageFail('INVALID_FIELD', 'idempotencyKey 必填', 400);
  if (!subjectKind || !objectId || !fromState || !toState || !actorId) {
    throw pageFail('INVALID_FIELD', 'subjectKind/objectId/fromState/toState/actorId 均必填', 400);
  }
  const payloadDigest = str(input.payloadDigest) ?? sha256Hex(JSON.stringify({ subjectKind, objectId, fromState, toState, reason: input.reason ?? null }));

  const client = await pool.connect();
  try {
    await client.query('begin');
    const prior = await client.query<{ id: string; payload_digest: string }>(
      `select id::text as id, payload_digest from command_receipt
        where tenant_id = $1 and command_code = $2 and idempotency_key = $3 for update`,
      [tenantId, commandCode, idempotencyKey],
    );
    if (prior.rows[0]) {
      if (prior.rows[0].payload_digest !== payloadDigest) {
        throw pageFail('IDEMPOTENCY_CONFLICT', `幂等键 ${idempotencyKey} 已用于不同请求摘要`, 409);
      }
      const ev = await client.query<Record<string, unknown>>(
        `select subject_id::text as subject_id, id::text as event_id, from_state, to_state,
                sequence_no::bigint as seq, occurred_at
           from business_state_event_data where tenant_id = $1 and receipt_id = $2
          order by sequence_no asc limit 1`,
        [tenantId, prior.rows[0].id],
      );
      await client.query('commit');
      const e = ev.rows[0];
      if (!e) throw pageFail('EVENT_NOT_FOUND', `回执 ${prior.rows[0].id} 无对应流转事件`, 409);
      return {
        subjectId: String(e.subject_id), eventId: String(e.event_id), receiptId: prior.rows[0].id,
        sequenceNo: Number(e.seq), fromState: String(e.from_state), toState: String(e.to_state),
        occurredAt: new Date(String(e.occurred_at)).toISOString(),
        replayed: true, commandCode, idempotencyKey,
      };
    }

    const receiptId = randomUUID();
    const outcome = str(input.outcome) ?? 'completed';
    await client.query(
      `insert into command_receipt (id, tenant_id, created_at, row_version, command_code, idempotency_key,
         payload_digest, actor_id, outcome, completed_at)
       values ($1, $2, now(), 1, $3, $4, $5, $6, $7, now())`,
      [receiptId, tenantId, commandCode, idempotencyKey, payloadDigest, actorId, outcome],
    );
    const res = await writeStateTransitionInTx(client, {
      tenantId, subjectKind, objectId, docType: input.docType, docNo: input.docNo,
      fromState, toState, actorId, reason: input.reason ?? null, receiptId,
    });
    await client.query('commit');
    return { ...res, replayed: false, commandCode, idempotencyKey };
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** 只读：按单据/主体查事件时间线（from_state 非空的业务流转事件）。 */
export async function listStateTransitions(
  db: Db,
  tenantId: string,
  opts: { subjectKind?: string; objectId?: string; receiptId?: string } = {},
): Promise<Array<Record<string, unknown>>> {
  const where: string[] = ['e.tenant_id = $1', 'd.from_state is not null'];
  const args: unknown[] = [tenantId];
  if (opts.subjectKind) { args.push(opts.subjectKind); where.push(`s.subject_kind = $${args.length}`); }
  if (opts.objectId) { args.push(opts.objectId); where.push(`s.object_id = $${args.length}`); }
  if (opts.receiptId) { args.push(opts.receiptId); where.push(`d.receipt_id = $${args.length}`); }
  const r = await db.query<Record<string, unknown>>(
    `select d.id::text as event_id, s.subject_kind, s.object_id::text as object_id, s.doc_type, s.doc_no,
            d.sequence_no::bigint as sequence_no, d.from_state, d.to_state, d.actor_id::text as actor_id,
            d.occurred_at, d.reason, d.receipt_id::text as receipt_id,
            cr.command_code, cr.idempotency_key, cr.outcome
       from business_state_event_data d
       join business_state_event e on e.tenant_id = d.tenant_id and e.id = d.id and e.created_at = d.created_at
       join business_subject s on s.tenant_id = d.tenant_id and s.id = d.subject_id
       left join command_receipt cr on cr.tenant_id = d.tenant_id and cr.id = d.receipt_id
      where ${where.join(' and ')}
      order by d.occurred_at asc, d.sequence_no asc`,
    args,
  );
  return r.rows.map((row) => ({
    ...row,
    sequence_no: Number(row.sequence_no),
    occurred_at: new Date(String(row.occurred_at)).toISOString(),
  }));
}
