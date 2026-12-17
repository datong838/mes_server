/**
 * pending-batch.ts —— 真实悬单任务批次（B02 · Q2 T2）
 *
 * 对 messageCenter 四段前置 SQL 命中的真实悬单批量生成 collaborationTask：
 *   · 每项来源单据 1 条任务，sourceKind/sourceId/sourceVersion 指向来源真实单据；
 *   · 幂等键 B02-pending-<段>-<sha1(sourceKind|sourceId) 前 20 位>，重放不新增；
 *   · 每条新任务同事务写 1 条 collaboration_event（null→pending）与 1 条 command_receipt；
 *   · 生成前用同一模块的计数 SQL 核对「枚举条数 = 四段计数」，不一致拒绝生成（不补零）。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { currentTenantId } from '../http/request-context.js';
import { pageFail, str } from '../page/page-support.js';
import {
  KIND_COLLABORATION,
  CMD_CREATE,
  assertActiveEmployee,
  resolveActorAccount,
} from './task-ontology.js';
import {
  PENDING_SEGMENTS,
  PENDING_SEGMENT_IDS,
  listPendingSourceItems,
  queryPendingSegmentCounts,
  segmentById,
  type PendingSegmentId,
  type PendingSourceItem,
} from './pending-sources.js';

type Json = Record<string, unknown>;

const CHUNK = 400;

function parseSegments(raw: unknown): PendingSegmentId[] {
  if (raw === undefined || raw === null || raw === '') return PENDING_SEGMENT_IDS;
  let list: string[];
  if (Array.isArray(raw)) list = raw.map((x) => String(x));
  else if (typeof raw === 'string') list = raw.split(',').map((x) => x.trim()).filter(Boolean);
  else throw pageFail('INVALID_SEGMENT', `segments 需为 ${PENDING_SEGMENT_IDS.join('/')} 数组或逗号串`, 400);
  if (list.length === 0) return PENDING_SEGMENT_IDS;
  for (const id of list) {
    if (!segmentById(id)) {
      throw pageFail('INVALID_SEGMENT', `未知悬单段 ${id}，可选 ${PENDING_SEGMENT_IDS.join('/')}`, 400);
    }
  }
  return Array.from(new Set(list)) as PendingSegmentId[];
}

export function pendingTaskKey(item: PendingSourceItem): string {
  const digest = createHash('sha1').update(`${item.sourceKind}|${item.sourceId}`).digest('hex').slice(0, 20);
  return `idem:B02-pending-${item.segment}-${digest}`;
}

function buildTaskDoc(
  item: PendingSourceItem,
  key: string,
  tenantId: string,
  fromEmployeeId: string,
  now: string,
): Json {
  return {
    title: item.title,
    fromRole: item.fromRole,
    toRole: item.toRole,
    status: 'pending',
    note: item.note,
    sourceKind: item.sourceKind,
    sourceId: item.sourceId,
    sourceVersion: item.sourceVersion,
    fromEmployeeId,
    toEmployeeId: null,
    dueAt: null,
    dueSource: null,
    independentApproval: false,
    claimedBy: null,
    claimedAt: null,
    acceptedAt: null,
    createdAt: now,
    updatedAt: now,
    createdBy: tenantId,
    version: '1',
    history: [{ from: null, to: 'pending', action: 'create', at: now }],
    batch: { source: 'B02-pending-batch', segment: item.segment, idemKey: key.slice(5) },
  };
}

interface BatchRow {
  key: string;
  doc: Json;
}

async function insertChunk(
  pool: Pool,
  tenantId: string,
  actorEmployeeId: string,
  accountId: string,
  rows: BatchRow[],
  now: string,
): Promise<{ createdKeys: Set<string>; replayed: number }> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const keys = rows.map((r) => r.key);
    const existed = await client.query<{ key: string }>(
      `select key from records_data
        where tenant_id=$1 and kind=$2 and key = any($3::text[])`,
      [tenantId, KIND_COLLABORATION, keys],
    );
    const existedSet = new Set(existed.rows.map((r) => r.key));
    const fresh = rows.filter((r) => !existedSet.has(r.key));
    if (fresh.length === 0) {
      await client.query('commit');
      return { createdKeys: new Set<string>(), replayed: rows.length };
    }
    const ins = await client.query<{ key: string }>(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       select $1, $2, t.k, t.d::jsonb, 1, $3::timestamptz, $3::timestamptz
         from unnest($4::text[], $5::text[]) as t(k, d)
       on conflict (tenant_id, kind, key) do nothing
       returning key`,
      [tenantId, KIND_COLLABORATION, now, fresh.map((r) => r.key), fresh.map((r) => JSON.stringify(r.doc))],
    );
    const inserted = new Set(ins.rows.map((r) => r.key));
    const created = fresh.filter((r) => inserted.has(r.key));
    if (created.length > 0) {
      const receiptIds = created.map(() => randomUUID());
      const idemKeys = created.map((r) => `${CMD_CREATE}:${r.key}`);
      const digests = created.map((r) => createHash('sha256').update(JSON.stringify(r.doc)).digest('hex'));
      await client.query(
        `insert into command_receipt
           (id, tenant_id, created_at, row_version, command_code, idempotency_key,
            payload_digest, actor_id, outcome, completed_at)
         select t.id, $1, $2::timestamptz, 1, $3, t.idem, t.digest, $4::uuid, 'posted', $2::timestamptz
           from unnest($5::uuid[], $6::text[], $7::text[]) as t(id, idem, digest)`,
        [tenantId, now, CMD_CREATE, accountId, receiptIds, idemKeys, digests],
      );
      await client.query(
        `insert into collaboration_event
           (tenant_id, task_id, sequence_no, from_status, to_status, actor,
            command_code, receipt_id, occurred_at)
         select $1, t.task, 1, null, 'pending', $2, $3, t.rid, $4::timestamptz
           from unnest($5::text[], $6::uuid[]) as t(task, rid)`,
        [tenantId, actorEmployeeId, CMD_CREATE, now, created.map((r) => r.key), receiptIds],
      );
    }
    await client.query('commit');
    return { createdKeys: inserted, replayed: rows.length - created.length };
  } catch (error) {
    try { await client.query('rollback'); } catch { /* 回滚失败不掩盖原错 */ }
    throw error;
  } finally {
    client.release();
  }
}

export interface PendingBatchResult {
  asOf: string;
  actor: { employeeId: string; name: string };
  segments: Array<{
    id: PendingSegmentId;
    title: string;
    count: number;
    counted: number;
    created: number;
    replayed: number;
  }>;
  total: { count: number; created: number; replayed: number };
  note: string;
}

/** 悬单任务批次：枚举四段悬单来源 → 幂等生成任务/事件/回执。 */
export async function generatePendingBatch(pool: Pool, body: Json): Promise<PendingBatchResult> {
  const tenantId = currentTenantId();
  const fromEmployeeId = str(body.fromEmployeeId);
  if (!fromEmployeeId) throw pageFail('MISSING_FIELD', '缺少参数 fromEmployeeId', 400);
  const segments = parseSegments(body.segments);
  const actor = await assertActiveEmployee(pool, tenantId, fromEmployeeId, 'fromEmployeeId');
  const accountId = await resolveActorAccount(pool, tenantId, fromEmployeeId);

  const [counts, items] = await Promise.all([
    queryPendingSegmentCounts(pool, tenantId),
    listPendingSourceItems(pool, tenantId, segments),
  ]);
  const bySegment = new Map<PendingSegmentId, PendingSourceItem[]>();
  for (const id of segments) bySegment.set(id, []);
  for (const it of items) bySegment.get(it.segment)?.push(it);

  // 前置门计数核对：枚举条数必须等于四段 SQL 计数；不一致拒绝生成（不把缺失当 0）
  const drift: string[] = [];
  for (const id of segments) {
    const enumerated = bySegment.get(id)?.length ?? 0;
    if (enumerated !== counts[id]) drift.push(`${id}: 枚举 ${enumerated} ≠ SQL ${counts[id]}`);
  }
  if (drift.length > 0) {
    throw pageFail('PRECONDITION_COUNT_DRIFT', `悬单枚举与四段计数不一致：${drift.join('；')}`, 409);
  }

  const now = new Date().toISOString();
  const segResult = new Map<PendingSegmentId, { count: number; created: number; replayed: number }>();
  for (const id of segments) segResult.set(id, { count: bySegment.get(id)?.length ?? 0, created: 0, replayed: 0 });

  let cursor = 0;
  while (cursor < items.length) {
    const slice = items.slice(cursor, cursor + CHUNK);
    cursor += CHUNK;
    const rows: BatchRow[] = slice.map((item) => {
      const key = pendingTaskKey(item);
      return { key, doc: buildTaskDoc(item, key, tenantId, fromEmployeeId, now) };
    });
    const r = await insertChunk(pool, tenantId, fromEmployeeId, accountId, rows, now);
    for (let i = 0; i < slice.length; i += 1) {
      const acc = segResult.get(slice[i].segment)!;
      if (r.createdKeys.has(rows[i].key)) acc.created += 1;
      else acc.replayed += 1;
    }
  }

  const segmentsOut = segments.map((id) => {
    const def = segmentById(id)!;
    const acc = segResult.get(id)!;
    return {
      id,
      title: def.title,
      count: acc.count,
      counted: counts[id],
      created: acc.created,
      replayed: acc.replayed,
    };
  });
  const total = {
    count: segmentsOut.reduce((s, x) => s + x.count, 0),
    created: segmentsOut.reduce((s, x) => s + x.created, 0),
    replayed: segmentsOut.reduce((s, x) => s + x.replayed, 0),
  };
  return {
    asOf: now,
    actor: { employeeId: actor.id, name: actor.name },
    segments: segmentsOut,
    total,
    note: '悬单任务按 messageCenter 四段前置 SQL 命中来源生成；每条任务同事务写 1 条 collaboration_event（null→pending）与 1 条 command_receipt；'
      + '幂等键 B02-pending-<段>-<来源哈希>，重放不新增。',
  };
}
