/**
 * im/push-outbox.ts —— B04 · IM 推送出站与三路径（Q4：im_push_outbox + 卡片推送/岗位池认领/系统内回执）
 *
 * 三路径（Q4 §2）：
 *   ① 推送（通知）：任务创建/受阻/超期/办结 → 群卡片消息（标题 + 承接岗 + 到期 + 深链）；
 *      只推卡片，不推正文/金额/密钥；发送≠送达≠已读≠已办。
 *   ② 认领（仅岗位池任务）：群内点卡片「认领」→ 深链回 MES → 任务 PATCH claim（首个生效）；
 *      定向任务（toEmployeeId 非空）卡片不提供认领深链。
 *   ③ 回执（系统内）：办理/批准/关闭一律系统内 PATCH，回执落 command_receipt；IM 侧永不承载回执。
 *
 * 出站表 im_push_outbox：幂等防重发（tenant_id, idempotency_key 唯一）、失败可重试累计 attempts、
 * 发送状态 pending|sent|failed；本模块只记「发过什么」，不承载任务状态。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export const PUSH_STATUSES = ['pending', 'sent', 'failed'] as const;
export type PushStatus = (typeof PUSH_STATUSES)[number];

export const TASK_EVENT_TYPES = ['created', 'blocked', 'overdue', 'done', 'claimed'] as const;
export type TaskEventType = (typeof TASK_EVENT_TYPES)[number];

/** 卡片深链默认指向 MES 跨岗协同（认领/办理都在 MES 内完成，群只提醒）。 */
export const CARD_DEEPLINK_BASE = '#/page/collaboration';

export interface PushOutboxRow {
  id: string;
  tenantId: string;
  taskId: string;
  eventType: string;
  groupId: string;
  idempotencyKey: string;
  status: PushStatus;
  msgId: string | null;
  attempts: number;
  lastError: string | null;
  payload: Record<string, unknown> | null;
  createdAt: string;
  sentAt: string | null;
}

/** 发送端口：调用腾讯 IM 群消息发送；测试可注入假实现。 */
export type PushSender = (input: { groupId: string; text: string }) => Promise<{ msgId: string }>;

/**
 * 构造任务卡片（最小化内容）：只含 任务标题 + 承接岗 + 到期 + 深链。
 * 不发正文/金额/密钥 —— 入参 task 只取白名单字段，note 等正文一律不进卡片。
 */
export function buildTaskCard(task: {
  id?: string;
  title: string;
  toRole?: string | null;
  dueAt?: string | null;
  toEmployeeId?: string | null;
}): { title: string; toRole: string; dueAt: string; deepLink: string; claimLink: string | null; text: string } {
  const title = String(task.title ?? '').slice(0, 60);
  const toRole = String(task.toRole ?? '未指定承接岗').slice(0, 30);
  const dueAt = task.dueAt ? String(task.dueAt) : '未设时限（无真源不编）';
  const id = task.id ? encodeURIComponent(String(task.id)) : '';
  const deepLink = id ? `${CARD_DEEPLINK_BASE}?taskId=${id}` : CARD_DEEPLINK_BASE;
  // 岗位池任务（toEmployeeId 为空）才带认领深链；定向任务无认领路径。
  const claimLink = task.toEmployeeId ? null : `${deepLink}&action=claim`;
  const lines = [
    `【协同任务】${title}`,
    `承接岗：${toRole}`,
    `到期：${dueAt}`,
    `查看：${deepLink}`,
  ];
  if (claimLink) lines.push(`认领（岗位池任务首个生效）：${claimLink}`);
  lines.push('仅提醒：发送≠送达≠已读≠已办；办理/批准/关闭请在系统内完成。');
  return { title, toRole, dueAt, deepLink, claimLink, text: lines.join('\n') };
}

interface DbRow {
  id: string;
  tenant_id: string;
  task_id: string;
  event_type: string;
  group_id: string;
  idempotency_key: string;
  status: string;
  msg_id: string | null;
  attempts: number;
  last_error: string | null;
  payload: Record<string, unknown> | null;
  created_at: Date;
  sent_at: Date | null;
}

function toRow(r: DbRow): PushOutboxRow {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    taskId: r.task_id,
    eventType: r.event_type,
    groupId: r.group_id,
    idempotencyKey: r.idempotency_key,
    status: r.status as PushStatus,
    msgId: r.msg_id,
    attempts: Number(r.attempts),
    lastError: r.last_error,
    payload: r.payload,
    createdAt: r.created_at.toISOString(),
    sentAt: r.sent_at ? r.sent_at.toISOString() : null,
  };
}

const COLS = `id, tenant_id, task_id, event_type, group_id, idempotency_key, status,
              msg_id, attempts, last_error, payload, created_at, sent_at`;

/**
 * 幂等入队：同一 (tenant, idempotencyKey) 只建一条；已存在则返回首次记录（replayed=true）。
 * 幂等键缺省由 taskId + eventType + groupId 派生摘要（同事件同群不重推）。
 */
export async function enqueuePush(
  client: Pool | PoolClient,
  input: {
    tenantId: string;
    taskId: string;
    eventType: string;
    groupId: string;
    payload?: Record<string, unknown>;
    idempotencyKey?: string;
  },
): Promise<{ row: PushOutboxRow; replayed: boolean }> {
  const idem =
    input.idempotencyKey ??
    `im_push:${input.taskId}:${input.eventType}:${input.groupId}`;
  const existed = await client.query<DbRow>(
    `select ${COLS} from im_push_outbox where tenant_id = $1 and idempotency_key = $2`,
    [input.tenantId, idem],
  );
  if (existed.rows[0]) return { row: toRow(existed.rows[0]), replayed: true };

  const r = await client.query<DbRow>(
    `insert into im_push_outbox
       (tenant_id, task_id, event_type, group_id, idempotency_key, status, payload)
     values ($1, $2, $3, $4, $5, 'pending', $6::jsonb)
     on conflict (tenant_id, idempotency_key) do nothing
     returning ${COLS}`,
    [input.tenantId, input.taskId, input.eventType, input.groupId, idem, JSON.stringify(input.payload ?? null)],
  );
  if (r.rows[0]) return { row: toRow(r.rows[0]), replayed: false };
  // 并发下另一事务先插入：读回首次记录
  const again = await client.query<DbRow>(
    `select ${COLS} from im_push_outbox where tenant_id = $1 and idempotency_key = $2`,
    [input.tenantId, idem],
  );
  return { row: toRow(again.rows[0]), replayed: true };
}

/**
 * 发送一条出站记录（带重试计数）：
 *   - pending/failed 可发；sent 不重发（返回 replayed=true）；
 *   - 每次尝试 attempts+1；成功→sent + msg_id + sent_at；失败→failed + last_error。
 * 发送端口抛错不冒泡（返回 row 且 status=failed），由调用方按 nextAttempt 决定重试节奏。
 */
export async function sendPushRow(
  pool: Pool,
  row: PushOutboxRow,
  sender: PushSender,
  text?: string,
): Promise<{ row: PushOutboxRow; replayed: boolean }> {
  if (row.status === 'sent') return { row, replayed: true };
  const payloadText =
    text ?? String((row.payload as { text?: string } | null)?.text ?? '');
  try {
    const r = await sender({ groupId: row.groupId, text: payloadText });
    const upd = await pool.query<DbRow>(
      `update im_push_outbox
          set status = 'sent', msg_id = $3, attempts = attempts + 1,
              last_error = null, sent_at = now()
        where tenant_id = $1 and id = $2
        returning ${COLS}`,
      [row.tenantId, row.id, String(r.msgId)],
    );
    return { row: toRow(upd.rows[0]), replayed: false };
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    const upd = await pool.query<DbRow>(
      `update im_push_outbox
          set status = 'failed', attempts = attempts + 1, last_error = $3
        where tenant_id = $1 and id = $2
        returning ${COLS}`,
      [row.tenantId, row.id, err.slice(0, 500)],
    );
    return { row: toRow(upd.rows[0]), replayed: false };
  }
}

/** 按任务列出出站记录（送达对账/排障用，只读）。 */
export async function listOutboxByTask(
  pool: Pool,
  tenantId: string,
  taskId: string,
): Promise<PushOutboxRow[]> {
  const r = await pool.query<DbRow>(
    `select ${COLS} from im_push_outbox
      where tenant_id = $1 and task_id = $2
      order by created_at asc, id asc`,
    [tenantId, taskId],
  );
  return r.rows.map(toRow);
}

/** 出站幂等键摘要（与 enqueuePush 缺省键一致，供对账/排查用）。 */
export function deriveIdempotencyKey(taskId: string, eventType: string, groupId: string): string {
  const raw = `im_push:${taskId}:${eventType}:${groupId}`;
  return raw.length <= 180 ? raw : `im_push:${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
}

/** 新出站记录 id 生成（测试与外部观察用）。 */
export function newOutboxId(): string {
  return randomUUID();
}
