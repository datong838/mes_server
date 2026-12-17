/**
 * production/sourceIntake.ts —— B06 / N13 生产来源落库与读取链路
 *
 * 背景（00-审核维护-技术方案-20261216 §三 N13）：
 *   ProductionPlanIntakeWorkspace 原来只读前端会话快照 useWorkspaceSnapshot('pln01-production-sources-v1')，
 *   服务端没有任何生产来源草稿/批准/发布接口（production_source_origin 0 行）→ 落库不等于 confirmed。
 *
 * 本模块提供：
 *   2a 落库：来源草稿（新建/完整修订）→ 独立批准（批准人≠编制人）→ 整单发布；
 *            发布同事务写 production_source_draft/…/production_source_release 账本 + 正式生产单
 *            production_order + 正式来源底表 production_source_origin（同事务失败整体回滚，不半写）。
 *   2b 读取：getIntakeView 返回与 pln01-production-sources-v1 等价的只读结构
 *            （source：permissions/released/history + status/operations/sourceMappings/validation），
 *            页面改读它后，新会话/无本地缓存仍 confirmed；本地快照只作断网降级。
 *
 * 校验口径（全部 400，不静默放行）：
 *   · 来源不存在 SOURCE_NOT_FOUND / 版本不符 SOURCE_VERSION_MISMATCH（工厂/产品/规格/路线/用料/订单行）；
 *   · 数量非法/单位不一致/来源和≠计划主量 → INVALID_FIELD / UOM_MISMATCH / SOURCE_SUM_MISMATCH；
 *   · 同一订单行多行合并核额超订单行订购量 → ORDER_REMAINING_EXCEEDED；
 *   · 独立批准同人 → SAME_PERSON_APPROVAL；批准版本/摘要不匹配或过期 → APPROVAL_NOT_MATCH / APPROVAL_EXPIRED；
 *   · 已发布再发布 → ALREADY_RELEASED；同幂等键重放返回 replayed=true 原结果。
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { pageFail, str } from '../page/page-support.js';
import { assertActiveEmployee, resolveActorAccount } from '../collaboration/task-ontology.js';
import { writeStateTransitionInTx } from '../state/businessStateEvent.js';
import { resolveProductionOrderSalesLineKey } from './orderLineKey.js';

type Db = Pool | PoolClient;

export const SOURCE_CONTENT_CONTRACT_CODE = 'production.plan.sources.1' as const;
export const RELEASE_COMMAND_CODE = 'production.releaseOrder' as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QTY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export interface ObjectRef { id: string; expectedVersion: string }
export interface PlanQuantity { value: string; uomId: string }
export type SourceAllocation =
  | { clientLineKey: string; sourceKind: 'sales_order'; quantity: PlanQuantity; salesOrderLine: ObjectRef }
  | { clientLineKey: string; sourceKind: 'stock'; quantity: PlanQuantity; stockIntent: { purpose: 'inventory_buffer'; reason: string } };

export interface SourceDraftBody {
  site: ObjectRef;
  item: ObjectRef;
  specRevision: ObjectRef;
  routeRevision: ObjectRef;
  bomRevision: ObjectRef | null;
  plannedQuantity: PlanQuantity;
  dueAt: string;
  priority: number;
  sourceAllocations: SourceAllocation[];
  businessDate: string | null;
  reason: string | null;
  sourceContentContractCode: typeof SOURCE_CONTENT_CONTRACT_CODE;
}

interface DraftRow {
  id: string; tenant_id: string; draft_no: string; state: string; version: string;
  current_revision_id: string; created_by: string; created_at: string; updated_at: string;
}
interface RevisionRow {
  id: string; tenant_id: string; draft_id: string; revision_no: number;
  body: SourceDraftBody; content_digest: string; created_by: string; created_at: string;
}
interface ApprovalRow {
  id: string; tenant_id: string; draft_id: string; draft_revision_id: string; draft_version: string;
  content_digest: string; approved_by: string; approved_at: string; valid_from: string; valid_until: string; state: string;
}
interface ReleaseRow {
  id: string; tenant_id: string; draft_id: string; draft_revision_id: string; approval_id: string;
  idempotency_key: string; production_order_id: string; order_no: string; receipt_id: string;
  snapshot_digest: string; snapshot: any; source_mapping_count: number; released_at: string; created_by: string;
}
interface ReleaseLineRow {
  id: string; tenant_id: string; release_id: string; line_no: number; client_line_key: string;
  source_kind: string; source_draft_line_id: string; source_origin_id: string;
  sales_order_line_id: string | null; order_allocation_id: string | null; stock_reason: string | null;
  source_quantity: string; uom_id: string; line_digest: string;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const hexOf = (s: string): string => sha256(s);

export function qtyMicro(v: unknown): bigint | null {
  if (typeof v !== 'string' || !QTY_RE.test(v)) return null;
  const [a, b = ''] = v.split('.');
  return BigInt(a) * 1000000n + BigInt(b.padEnd(6, '0'));
}

function microToDecimal(n: bigint): string {
  const a = n / 1000000n;
  const b = (n % 1000000n).toString().padStart(6, '0').replace(/0+$/, '');
  return b ? `${a}.${b}` : `${a}`;
}

function normalizeQtyText(v: string | number): string {
  const s = String(v);
  if (!s.includes('.')) return s;
  const t = s.replace(/0+$/, '').replace(/\.$/, '');
  return t || '0';
}

function pad2(n: number): string { return String(n).padStart(2, '0'); }
function compactDate(d: Date): string {
  const c = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${c.getUTCFullYear()}${pad2(c.getUTCMonth() + 1)}${pad2(c.getUTCDate())}`;
}
function isoOf(v: unknown): string | null {
  const t = Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function normalizeRef(raw: unknown, label: string): ObjectRef {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== 'object') throw pageFail('MISSING_FIELD', `缺少参数 ${label}`, 400);
  const id = str(o.id);
  const expectedVersion = str(o.expectedVersion);
  if (!id) throw pageFail('MISSING_FIELD', `缺少参数 ${label}.id`, 400);
  if (!UUID_RE.test(id)) throw pageFail('INVALID_FIELD', `${label}.id 不是有效 UUID：${id}`, 400);
  if (!expectedVersion) throw pageFail('MISSING_FIELD', `缺少参数 ${label}.expectedVersion`, 400);
  return { id, expectedVersion };
}

function normalizeQuantity(raw: unknown, label: string): PlanQuantity {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== 'object') throw pageFail('MISSING_FIELD', `缺少参数 ${label}`, 400);
  const value = str(o.value);
  const uomId = str(o.uomId);
  if (!value) throw pageFail('MISSING_FIELD', `缺少参数 ${label}.value`, 400);
  const m = qtyMicro(value);
  if (m === null || m <= 0n) throw pageFail('INVALID_FIELD', `${label}.value 须为大于零、最多六位小数的数量：${value}`, 400);
  if (!uomId) throw pageFail('MISSING_FIELD', `缺少参数 ${label}.uomId`, 400);
  if (!UUID_RE.test(uomId)) throw pageFail('INVALID_FIELD', `${label}.uomId 不是有效 UUID：${uomId}`, 400);
  return { value, uomId };
}

const REF_TABLES: Array<{ key: 'site' | 'item' | 'specRevision' | 'routeRevision' | 'bomRevision'; label: string; table: string }> = [
  { key: 'site', label: '工厂', table: 'site' },
  { key: 'item', label: '产品', table: 'item' },
  { key: 'specRevision', label: '规格', table: 'product_spec_revision' },
  { key: 'routeRevision', label: '路线', table: 'route_revision' },
  { key: 'bomRevision', label: '物料清单', table: 'bom_revision' },
];

async function assertRefCurrent(db: Db, tenantId: string, ref: ObjectRef, label: string, table: string): Promise<void> {
  const r = await db.query<{ id: string; row_version: string }>(
    `select id::text as id, row_version::text as row_version from ${table} where tenant_id = $1 and id = $2`,
    [tenantId, ref.id],
  );
  const row = r.rows[0];
  if (!row) throw pageFail('SOURCE_NOT_FOUND', `「${label}」来源不存在：${ref.id}`, 400);
  if (row.row_version !== ref.expectedVersion) {
    throw pageFail('SOURCE_VERSION_MISMATCH', `「${label}」版本不符：期望 ${ref.expectedVersion}，当前 ${row.row_version}`, 400);
  }
}

/** 校验并规范化草稿正文；任何来源不存在/版本不符/数量不成立 → 400，不落库。 */
export async function validateDraftBody(db: Db, tenantId: string, raw: unknown): Promise<SourceDraftBody> {
  const r = (raw ?? {}) as Record<string, unknown>;
  const site = normalizeRef(r.site, 'site');
  const item = normalizeRef(r.item, 'item');
  const specRevision = normalizeRef(r.specRevision, 'specRevision');
  const routeRevision = normalizeRef(r.routeRevision, 'routeRevision');
  const bomRevision = r.bomRevision == null ? null : normalizeRef(r.bomRevision, 'bomRevision');
  const plannedQuantity = normalizeQuantity(r.plannedQuantity, 'plannedQuantity');
  if (!UUID_RE.test(plannedQuantity.uomId)) throw pageFail('INVALID_FIELD', 'plannedQuantity.uomId 不是有效 UUID', 400);
  const uom = await db.query(`select 1 from uom where tenant_id = $1 and id = $2`, [tenantId, plannedQuantity.uomId]);
  if (!uom.rows[0]) throw pageFail('SOURCE_NOT_FOUND', `「计划单位」来源不存在：${plannedQuantity.uomId}`, 400);

  const dueAt = str(r.dueAt);
  if (!dueAt) throw pageFail('MISSING_FIELD', '缺少参数 dueAt', 400);
  if (!DT_RE.test(dueAt) || !Number.isFinite(Date.parse(dueAt))) {
    throw pageFail('INVALID_FIELD', `dueAt 须为带时区的 ISO 时刻：${dueAt}`, 400);
  }
  const priority = Number(r.priority);
  if (!Number.isInteger(priority) || priority < 1) throw pageFail('INVALID_FIELD', 'priority 须为正整数', 400);
  const businessDate = r.businessDate == null ? null : String(r.businessDate);
  if (businessDate !== null && !DATE_RE.test(businessDate)) throw pageFail('INVALID_FIELD', `businessDate 须为 YYYY-MM-DD：${businessDate}`, 400);
  const reason = r.reason == null ? null : String(r.reason);
  if (reason !== null && reason.length > 2000) throw pageFail('INVALID_FIELD', 'reason 最多 2000 字', 400);

  // 工程引用原件：不存在 / 版本不符 → 400
  for (const def of REF_TABLES) {
    const ref = (def.key === 'site' ? site : def.key === 'item' ? item : def.key === 'specRevision' ? specRevision
      : def.key === 'routeRevision' ? routeRevision : bomRevision);
    if (ref) await assertRefCurrent(db, tenantId, ref, def.label, def.table);
  }

  const rawLines = r.sourceAllocations;
  if (!Array.isArray(rawLines) || rawLines.length < 1 || rawLines.length > 500) {
    throw pageFail('INVALID_FIELD', 'sourceAllocations 须提供 1–500 行来源', 400);
  }
  const seenKeys = new Set<string>();
  const allocations: SourceAllocation[] = [];
  let sum = 0n;
  const orderSums = new Map<string, bigint>();
  for (let i = 0; i < rawLines.length; i++) {
    const line = (rawLines[i] ?? {}) as Record<string, unknown>;
    const key = str(line.clientLineKey);
    if (!key || key.length > 128) throw pageFail('INVALID_FIELD', `第 ${i + 1} 行 clientLineKey 须填写且不超过 128 字`, 400);
    if (seenKeys.has(key)) throw pageFail('INVALID_FIELD', `来源行编号重复：${key}`, 400);
    seenKeys.add(key);
    const kind = str(line.sourceKind);
    if (kind !== 'sales_order' && kind !== 'stock') throw pageFail('INVALID_FIELD', `来源行 ${key} sourceKind 须为 sales_order 或 stock`, 400);
    const quantity = normalizeQuantity(line.quantity, `sourceAllocations[${i}].quantity`);
    if (quantity.uomId !== plannedQuantity.uomId) {
      throw pageFail('UOM_MISMATCH', `来源行 ${key} 单位与计划主量单位不一致，且没有受准换算`, 400);
    }
    const m = qtyMicro(quantity.value)!;
    sum += m;
    if (kind === 'sales_order') {
      const soRef = normalizeRef(line.salesOrderLine, `sourceAllocations[${i}].salesOrderLine`);
      const sol = await db.query<{ id: string; row_version: string; ordered_qty: string; uom_id: string }>(
        `select id::text as id, row_version::text as row_version, ordered_qty::text as ordered_qty, uom_id::text as uom_id
           from sales_order_line where tenant_id = $1 and id = $2`,
        [tenantId, soRef.id],
      );
      const row = sol.rows[0];
      if (!row) throw pageFail('SOURCE_NOT_FOUND', `「订单行」来源不存在：${soRef.id}`, 400);
      if (row.row_version !== soRef.expectedVersion) {
        throw pageFail('SOURCE_VERSION_MISMATCH', `「订单行」版本不符：期望 ${soRef.expectedVersion}，当前 ${row.row_version}`, 400);
      }
      if (row.uom_id !== plannedQuantity.uomId) throw pageFail('UOM_MISMATCH', `订单行 ${soRef.id} 单位与本次计划单位不一致`, 400);
      orderSums.set(soRef.id, (orderSums.get(soRef.id) ?? 0n) + m);
      allocations.push({ clientLineKey: key, sourceKind: 'sales_order', quantity, salesOrderLine: soRef });
    } else {
      const intent = (line.stockIntent ?? null) as Record<string, unknown> | null;
      const stockReason = str(intent?.reason)?.trim();
      if (!intent || intent.purpose !== 'inventory_buffer' || !stockReason || stockReason.length > 2000) {
        throw pageFail('INVALID_FIELD', `备库来源行 ${key} 须有 purpose=inventory_buffer 且原因非空（≤2000 字）`, 400);
      }
      allocations.push({ clientLineKey: key, sourceKind: 'stock', quantity, stockIntent: { purpose: 'inventory_buffer', reason: stockReason } });
    }
  }
  const planMicro = qtyMicro(plannedQuantity.value)!;
  if (sum !== planMicro) {
    throw pageFail('SOURCE_SUM_MISMATCH', `全部来源数量之和（${microToDecimal(sum)}）必须等于计划主量（${plannedQuantity.value}）；不能只发布已凑齐的一部分`, 400);
  }
  // 同一订单分散多行：合并核订单行订购量（不按单行放宽）
  for (const [solId, total] of orderSums) {
    const sol = await db.query<{ ordered_qty: string }>(
      `select ordered_qty::text as ordered_qty from sales_order_line where tenant_id = $1 and id = $2`,
      [tenantId, solId],
    );
    const ordered = qtyMicro(normalizeQtyText(sol.rows[0]?.ordered_qty ?? '0'));
    if (ordered === null || total > ordered) {
      throw pageFail('ORDER_REMAINING_EXCEEDED', `订单行 ${solId} 本次来源合计（${microToDecimal(total)}）超过其订购量（${sol.rows[0]?.ordered_qty ?? '未知'}）`, 400);
    }
  }
  return {
    site, item, specRevision, routeRevision, bomRevision,
    plannedQuantity, dueAt, priority: priority,
    sourceAllocations: allocations,
    businessDate, reason,
    sourceContentContractCode: SOURCE_CONTENT_CONTRACT_CODE,
  };
}

async function loadDraftRow(db: Db, tenantId: string, key: string): Promise<DraftRow | null> {
  if (UUID_RE.test(key)) {
    const r = await db.query<DraftRow>(`select * from production_source_draft where tenant_id = $1 and id = $2`, [tenantId, key]);
    if (r.rows[0]) return r.rows[0];
  }
  const r = await db.query<DraftRow>(`select * from production_source_draft where tenant_id = $1 and draft_no = $2`, [tenantId, key]);
  return r.rows[0] ?? null;
}

async function requireDraft(db: Db, tenantId: string, key: string): Promise<DraftRow> {
  const d = await loadDraftRow(db, tenantId, key);
  if (!d) throw pageFail('DRAFT_NOT_FOUND', `生产来源草稿不存在：${key}`, 404);
  return d;
}

async function loadRevision(db: Db, tenantId: string, revisionId: string): Promise<RevisionRow> {
  const r = await db.query<RevisionRow>(`select * from production_source_draft_revision where tenant_id = $1 and id = $2`, [tenantId, revisionId]);
  if (!r.rows[0]) throw pageFail('REVISION_NOT_FOUND', `草稿修订不存在：${revisionId}`, 404);
  return r.rows[0];
}

async function nextDraftNo(db: Db, tenantId: string): Promise<string> {
  const prefix = `PSD-${compactDate(new Date())}-`;
  const c = await db.query<{ n: string }>(`select count(*)::text as n from production_source_draft where tenant_id = $1 and draft_no like $2`, [tenantId, `${prefix}%`]);
  let n = Number(c.rows[0]?.n ?? 0) + 1;
  for (let i = 0; i < 100; i++) {
    const no = `${prefix}${String(n).padStart(2, '0')}`;
    const hit = await db.query(`select 1 from production_source_draft where tenant_id = $1 and draft_no = $2`, [tenantId, no]);
    if (!hit.rows[0]) return no;
    n += 1;
  }
  return `${prefix}${randomUUID().slice(0, 8).toUpperCase()}`;
}

export interface CreateDraftInput { draftNo?: string; authorEmployeeId: string; body: Record<string, unknown> }
export interface DraftResultView {
  id: string; draftNo: string; state: string; version: number; currentRevisionId: string;
  revisionNo: number; contentDigest: string; author: { id: string; code: string; name: string };
  createdAt: string; updatedAt: string; body: SourceDraftBody;
}

/** 2a 新建来源草稿（同时落固定修订 1）。 */
export async function createSourceDraft(pool: Pool, tenantId: string, raw: Record<string, unknown>): Promise<DraftResultView> {
  const authorId = str(raw.authorEmployeeId);
  if (!authorId) throw pageFail('MISSING_FIELD', '缺少参数 authorEmployeeId（编制人）', 400);
  const author = await assertActiveEmployee(pool, tenantId, authorId, '编制人');
  const body = await validateDraftBody(pool, tenantId, raw.body ?? raw);
  const contentDigest = hexOf(JSON.stringify(body));
  const draftNo = str(raw.draftNo) ?? await nextDraftNo(pool, tenantId);
  const id = randomUUID();
  const revId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('begin');
    const exists = await client.query(`select 1 from production_source_draft where tenant_id = $1 and draft_no = $2`, [tenantId, draftNo]);
    if (exists.rows[0]) throw pageFail('DRAFT_NO_EXISTS', `来源草稿号已存在：${draftNo}`, 409);
    await client.query(
      `insert into production_source_draft (id, tenant_id, draft_no, state, version, current_revision_id, created_by)
       values ($1, $2, $3, 'draft', 1, $4, $5)`,
      [id, tenantId, draftNo, revId, authorId],
    );
    await client.query(
      `insert into production_source_draft_revision (id, tenant_id, draft_id, revision_no, body, content_digest, created_by)
       values ($1, $2, $3, 1, $4::jsonb, $5, $6)`,
      [revId, tenantId, id, JSON.stringify(body), contentDigest, authorId],
    );
    await client.query('commit');
    return await draftView(pool, tenantId, id, author);
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function draftView(db: Db, tenantId: string, draftId: string, authorOverride?: { id: string; name: string; code?: string }): Promise<DraftResultView> {
  const d = await requireDraft(db, tenantId, draftId);
  const rev = await loadRevision(db, tenantId, d.current_revision_id);
  let author = authorOverride;
  if (!author) {
    const e = await db.query<{ id: string; code: string; name: string }>(`select id::text as id, code, name from employee where tenant_id = $1 and id = $2`, [tenantId, d.created_by]);
    author = e.rows[0] ?? { id: d.created_by, code: '', name: '' };
  }
  return {
    id: d.id, draftNo: d.draft_no, state: d.state, version: Number(d.version),
    currentRevisionId: d.current_revision_id, revisionNo: rev.revision_no, contentDigest: rev.content_digest,
    author: { id: author.id, code: author.code ?? '', name: author.name ?? '' },
    createdAt: new Date(d.created_at).toISOString(), updatedAt: new Date(d.updated_at).toISOString(), body: rev.body,
  };
}

/** 2a 完整修订草稿：保留旧修订，写新修订并推进 version；已发布不可修订。 */
export async function reviseSourceDraft(pool: Pool, tenantId: string, draftKey: string, raw: Record<string, unknown>): Promise<DraftResultView> {
  const d = await requireDraft(pool, tenantId, draftKey);
  if (d.state === 'released') throw pageFail('ALREADY_RELEASED', `草稿 ${d.draft_no} 已发布，不能再修订`, 409);
  const expectedVersion = str(raw.expectedVersion);
  if (!expectedVersion) throw pageFail('MISSING_FIELD', '缺少参数 expectedVersion（原草稿版本）', 400);
  if (expectedVersion !== String(d.version)) throw pageFail('VERSION_MISMATCH', `草稿版本不符：期望 ${expectedVersion}，当前 ${d.version}`, 400);
  const authorId = str(raw.authorEmployeeId);
  if (!authorId) throw pageFail('MISSING_FIELD', '缺少参数 authorEmployeeId（编制人）', 400);
  await assertActiveEmployee(pool, tenantId, authorId, '编制人');
  const body = await validateDraftBody(pool, tenantId, raw.body ?? raw);
  const contentDigest = hexOf(JSON.stringify(body));
  const nextVersion = Number(d.version) + 1;
  const revId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('begin');
    const lock = await client.query<DraftRow>(
      `select * from production_source_draft where tenant_id = $1 and id = $2 for update`, [tenantId, d.id],
    );
    const cur = lock.rows[0];
    if (!cur || String(cur.version) !== expectedVersion) throw pageFail('VERSION_MISMATCH', '并发修订：草稿版本已变化，请重新读取', 400);
    if (cur.state === 'released') throw pageFail('ALREADY_RELEASED', `草稿 ${cur.draft_no} 已发布，不能再修订`, 409);
    await client.query(
      `insert into production_source_draft_revision (id, tenant_id, draft_id, revision_no, body, content_digest, created_by)
       values ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [revId, tenantId, d.id, nextVersion, JSON.stringify(body), contentDigest, authorId],
    );
    await client.query(
      `update production_source_draft set version = $2, current_revision_id = $3, updated_at = now()
        where tenant_id = $1 and id = $4`,
      [tenantId, nextVersion, revId, d.id],
    );
    // 已批准稿再修订：状态 approved → draft 也必须同事务写回执 + 状态流转事件（禁止裸改 status）
    if (cur.state !== 'draft') {
      const actorAccount = await resolveActorAccount(client, tenantId, authorId);
      const reviseReceiptId = randomUUID();
      const reviseDigest = hexOf(JSON.stringify({ draftId: d.id, version: nextVersion, contentDigest }));
      await client.query(
        `insert into command_receipt (id, tenant_id, created_at, row_version, command_code, idempotency_key, payload_digest, actor_id, outcome, completed_at)
         values ($1, $2, now(), 1, 'production.reviseSource', $3, $4, $5, 'completed', now())`,
        [reviseReceiptId, tenantId, `revise-source:${d.id}:v${nextVersion}`, reviseDigest, actorAccount],
      );
      await writeStateTransitionInTx(client, {
        tenantId, subjectKind: 'production_source_draft', objectId: d.id, docNo: d.draft_no,
        table: 'production_source_draft', statusColumn: 'state',
        fromState: cur.state, toState: 'draft', actorId: actorAccount,
        reason: `修订生产来源草稿至 v${nextVersion}`, receiptId: reviseReceiptId,
      });
    }
    await client.query('commit');
    return await draftView(pool, tenantId, d.id);
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export interface ApprovalResultView {
  id: string; draftId: string; draftRevisionId: string; draftVersion: number; contentDigest: string;
  approvedBy: { id: string; name: string; code?: string }; approvedAt: string; validFrom: string; validUntil: string; state: string;
}

/** 2a 独立批准：批准人须为在职员工且 ≠ 编制人（同人 400）；绑定当前修订/版本/摘要与有效窗。 */
export async function approveSourceDraft(pool: Pool, tenantId: string, draftKey: string, raw: Record<string, unknown>): Promise<ApprovalResultView> {
  const d = await requireDraft(pool, tenantId, draftKey);
  if (d.state === 'released') throw pageFail('ALREADY_RELEASED', `草稿 ${d.draft_no} 已发布，不需要再批准`, 409);
  const expectedVersion = str(raw.expectedVersion);
  if (expectedVersion && expectedVersion !== String(d.version)) {
    throw pageFail('VERSION_MISMATCH', `草稿版本不符：期望 ${expectedVersion}，当前 ${d.version}`, 400);
  }
  const approverId = str(raw.approverEmployeeId);
  if (!approverId) throw pageFail('MISSING_FIELD', '缺少参数 approverEmployeeId（独立批准人）', 400);
  const approver = await assertActiveEmployee(pool, tenantId, approverId, '批准人');
  if (approver.id === d.created_by) {
    throw pageFail('SAME_PERSON_APPROVAL', '独立批准须由编制人以外的责任岗办理：批准人与编制人相同', 400);
  }
  const rev = await loadRevision(pool, tenantId, d.current_revision_id);
  const now = new Date();
  const validFrom = str(raw.validFrom) ? isoOf(raw.validFrom) : now.toISOString();
  const validUntil = str(raw.validUntil) ? isoOf(raw.validUntil) : new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
  if (!validFrom || !validUntil) throw pageFail('INVALID_FIELD', 'validFrom/validUntil 须为合法时刻', 400);
  if (Date.parse(validUntil) <= Date.parse(validFrom)) throw pageFail('INVALID_FIELD', '批准有效窗须满足 validUntil > validFrom', 400);
  const id = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `update production_source_approval set state = 'revoked' where tenant_id = $1 and draft_revision_id = $2 and state = 'active'`,
      [tenantId, rev.id],
    );
    await client.query(
      `insert into production_source_approval
         (id, tenant_id, draft_id, draft_revision_id, draft_version, content_digest, approved_by, approved_at, valid_from, valid_until, state)
       values ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, 'active')`,
      [id, tenantId, d.id, rev.id, d.version, rev.content_digest, approver.id, validFrom, validUntil],
    );
    const lockDraft = await client.query<{ state: string; draft_no: string }>(
      `select state, draft_no from production_source_draft where tenant_id = $1 and id = $2 for update`,
      [tenantId, d.id],
    );
    const curState = lockDraft.rows[0]?.state ?? d.state;
    if (curState === 'draft') {
      // 独立批准是真实写命令：同事务写回执 + draft → approved 流转事件（CAS）
      const approverAccount = await resolveActorAccount(client, tenantId, approver.id);
      const apprReceiptId = randomUUID();
      const apprDigest = hexOf(JSON.stringify({ draftId: d.id, rev: rev.id, approvalId: id, version: String(d.version) }));
      await client.query(
        `insert into command_receipt (id, tenant_id, created_at, row_version, command_code, idempotency_key, payload_digest, actor_id, outcome, completed_at)
         values ($1, $2, now(), 1, 'production.approveSource', $3, $4, $5, 'completed', now())`,
        [apprReceiptId, tenantId, `approve-source:${d.id}:v${d.version}:${approver.id}`, apprDigest, approverAccount],
      );
      await writeStateTransitionInTx(client, {
        tenantId, subjectKind: 'production_source_draft', objectId: d.id, docNo: lockDraft.rows[0]?.draft_no ?? d.draft_no,
        table: 'production_source_draft', statusColumn: 'state',
        fromState: 'draft', toState: 'approved', actorId: approverAccount,
        reason: '独立批准生产来源草稿（批准人≠编制人）', receiptId: apprReceiptId,
      });
    } else {
      // 已批准稿重新批准：只换批准记录（作废旧批准），状态不变、不写状态流转事件
      await client.query(`update production_source_draft set updated_at = now() where tenant_id = $1 and id = $2`, [tenantId, d.id]);
    }
    await client.query('commit');
    return {
      id, draftId: d.id, draftRevisionId: rev.id, draftVersion: Number(d.version), contentDigest: rev.content_digest,
      approvedBy: { id: approver.id, name: approver.name, code: '' },
      approvedAt: new Date().toISOString(), validFrom: new Date(validFrom).toISOString(), validUntil: new Date(validUntil).toISOString(), state: 'active',
    };
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export interface ReleaseResultView {
  draftId: string; draftNo: string; state: 'released'; replayed: boolean;
  releaseId: string; productionOrderId: string; productionOrderNo: string; receiptId: string;
  idempotencyKey: string; releasedAt: string; snapshotDigest: string; sourceMappingCount: number;
  sourceMappings: Array<Record<string, unknown>>;
  sourceOriginRows?: number;
  /** D03 P-01：工单主承接键（唯一订单行来源时写入；多订单行/纯备库为 null）。 */
  salesOrderLineId: string | null;
  orderLineKeyBasis: string;
}

async function buildReleaseResult(db: Db, tenantId: string, release: ReleaseRow, draft: DraftRow, replayed: boolean): Promise<ReleaseResultView> {
  const lines = await loadReleaseLines(db, tenantId, release.id);
  const originRow = await db.query<{ c: string }>(
    `select count(*)::text as c from production_source_origin where tenant_id = $1 and production_order_id = $2`,
    [tenantId, release.production_order_id]);
  return {
    draftId: draft.id, draftNo: draft.draft_no, state: 'released', replayed,
    releaseId: release.id, productionOrderId: release.production_order_id, productionOrderNo: release.order_no,
    receiptId: release.receipt_id, idempotencyKey: release.idempotency_key,
    releasedAt: new Date(release.released_at).toISOString(), snapshotDigest: release.snapshot_digest,
    sourceMappingCount: release.source_mapping_count,
    sourceMappings: lines.map(lineView),
    sourceOriginRows: Number(originRow.rows[0]?.c ?? 0),
    salesOrderLineId: release.snapshot?.result?.salesOrderLineId ?? null,
    orderLineKeyBasis: release.snapshot?.result?.orderLineKeyBasis ?? 'legacy',
  };
}

function lineView(r: ReleaseLineRow): Record<string, unknown> {
  return {
    lineNo: r.line_no, clientLineKey: r.client_line_key, sourceKind: r.source_kind,
    sourceOriginId: r.source_origin_id, sourceDraftLineId: r.source_draft_line_id,
    salesOrderLineId: r.sales_order_line_id, orderAllocationId: r.order_allocation_id,
    stockReason: r.stock_reason,
    // 键序与 scopeBody.sources[].quantity（jsonb 规范化后 uomId 在前）保持一致，供前端逐行严格比对。
    sourceQuantity: { uomId: r.uom_id, value: normalizeQtyText(r.source_quantity) },
    lineDigest: r.line_digest,
  };
}

async function loadReleaseLines(db: Db, tenantId: string, releaseId: string): Promise<ReleaseLineRow[]> {
  const r = await db.query<ReleaseLineRow>(
    `select * from production_source_release_line where tenant_id = $1 and release_id = $2 order by line_no asc`,
    [tenantId, releaseId],
  );
  return r.rows;
}

async function loadReleaseByKey(db: Db, tenantId: string, key: string): Promise<ReleaseRow | null> {
  const r = await db.query<ReleaseRow>(`select * from production_source_release where tenant_id = $1 and idempotency_key = $2`, [tenantId, key]);
  return r.rows[0] ?? null;
}

async function loadReleaseByDraft(db: Db, tenantId: string, draftId: string): Promise<ReleaseRow | null> {
  const r = await db.query<ReleaseRow>(`select * from production_source_release where tenant_id = $1 and draft_id = $2`, [tenantId, draftId]);
  return r.rows[0] ?? null;
}

interface RouteNode { key: string; name: string; predecessors: string[] }

async function loadRouteNodes(db: Db, tenantId: string, routeRevisionId: string): Promise<RouteNode[]> {
  const r = await db.query<{ step_no: number; name: string | null }>(
    `select s.step_no, ot.name as name
       from route_step s
       left join operation_type ot on ot.tenant_id = s.tenant_id and ot.id = s.operation_type_id
      where s.tenant_id = $1 and s.route_revision_id = $2
      order by s.step_no asc
      limit 100`,
    [tenantId, routeRevisionId],
  );
  return r.rows.map((row, i) => ({
    key: `S${row.step_no}`,
    name: (row.name && row.name.trim()) ? row.name.trim() : `第${i + 1}道工序`,
    predecessors: i === 0 ? [] : [`S${r.rows[i - 1].step_no}`],
  }));
}

/** 2a 整单发布：独立批准 + 原修订 → 生产单 + 工序事实 + 来源映射 + 正式来源底表（同事务）。 */
export async function releaseSourceDraft(pool: Pool, tenantId: string, draftKey: string, raw: Record<string, unknown>): Promise<ReleaseResultView> {
  const idempotencyKey = str(raw.idempotencyKey);
  if (!idempotencyKey) throw pageFail('MISSING_FIELD', '缺少参数 idempotencyKey', 400);
  if (idempotencyKey.length > 128) throw pageFail('INVALID_FIELD', 'idempotencyKey 最多 128 字', 400);
  const d = await requireDraft(pool, tenantId, draftKey);
  const priorKey = await loadReleaseByKey(pool, tenantId, idempotencyKey);
  if (priorKey) {
    if (priorKey.draft_id !== d.id) throw pageFail('IDEMPOTENCY_CONFLICT', `幂等键 ${idempotencyKey} 已用于其他草稿的发布`, 409);
    return buildReleaseResult(pool, tenantId, priorKey, d, true);
  }
  if (d.state === 'released') {
    const rel = await loadReleaseByDraft(pool, tenantId, d.id);
    if (rel && rel.idempotency_key === idempotencyKey) return buildReleaseResult(pool, tenantId, rel, d, true);
    throw pageFail('ALREADY_RELEASED', `草稿 ${d.draft_no} 已发布（原请求号 ${rel?.idempotency_key ?? '未知'}），不能重复发布`, 409);
  }
  const expectedVersion = str(raw.expectedVersion);
  if (expectedVersion && expectedVersion !== String(d.version)) {
    throw pageFail('VERSION_MISMATCH', `草稿版本不符：期望 ${expectedVersion}，当前 ${d.version}`, 400);
  }
  const rev = await loadRevision(pool, tenantId, d.current_revision_id);
  // 独立批准必须精确覆盖当前修订/版本/摘要且在有效窗内
  const appr = raw.approvalId
    ? await pool.query<ApprovalRow>(`select * from production_source_approval where tenant_id = $1 and id = $2`, [tenantId, str(raw.approvalId)])
    : await pool.query<ApprovalRow>(
        `select * from production_source_approval where tenant_id = $1 and draft_revision_id = $2 and state = 'active' limit 1`, [tenantId, rev.id],
      );
  const approval = appr.rows[0];
  if (!approval) throw pageFail('APPROVAL_NOT_FOUND', '本稿还没有独立批准，不能发布', 400);
  if (approval.state !== 'active' || approval.draft_revision_id !== rev.id || String(approval.draft_version) !== String(d.version)
      || approval.content_digest !== rev.content_digest) {
    throw pageFail('APPROVAL_NOT_MATCH', '独立批准与本稿当前修订/版本/内容摘要不匹配，请交原审批责任岗重新办理', 400);
  }
  const now = new Date();
  if (now.getTime() < Date.parse(approval.valid_from) || now.getTime() > Date.parse(approval.valid_until)) {
    throw pageFail('APPROVAL_EXPIRED', `当前时刻不在原批准有效窗（${new Date(approval.valid_from).toISOString()} ~ ${new Date(approval.valid_until).toISOString()}）内`, 400);
  }
  const actorEmployeeId = str(raw.actorEmployeeId) ?? str(raw.approverEmployeeId);
  if (!actorEmployeeId) throw pageFail('MISSING_FIELD', '缺少参数 actorEmployeeId（发布经办人）', 400);
  await assertActiveEmployee(pool, tenantId, actorEmployeeId, '发布经办人');
  const body = await validateDraftBody(pool, tenantId, rev.body);   // 发布时重核来源原版本
  if (hexOf(JSON.stringify(body)) !== rev.content_digest) {
    throw pageFail('CONTENT_CHANGED', '本稿内容与已保存修订摘要不一致，请重新保存修订后再发布', 400);
  }
  const routeNodes = await loadRouteNodes(pool, tenantId, body.routeRevision.id);
  if (!routeNodes.length) throw pageFail('ROUTE_STEPS_MISSING', '原路线没有工序步骤，不能生成生产单工序', 400);
  const policy = await pool.query<{ id: string }>(`select id::text as id from business_rule_revision where tenant_id = $1 order by created_at asc limit 1`, [tenantId]);
  const releasePolicyRevisionId = policy.rows[0]?.id;
  if (!releasePolicyRevisionId) throw pageFail('RELEASE_POLICY_MISSING', '缺少发布规则版本（business_rule_revision 0 行），不能落库发布', 409);

  const releaseId = randomUUID();
  const receiptId = randomUUID();
  const productionOrderId = randomUUID();
  const releasedAtIso = now.toISOString();
  const sumMicro = body.sourceAllocations.reduce((n, l) => n + qtyMicro(l.quantity.value)!, 0n);
  const totalQty = microToDecimal(sumMicro);
  const scopeBody = {
    draftId: d.id, draftRevisionId: rev.id,
    site: body.site, item: body.item, specRevision: body.specRevision,
    routeRevision: body.routeRevision, bomRevision: body.bomRevision,
    sources: body.sourceAllocations,
  };
  const routeSnapshot = {
    complete: true, snapshotId: `ROUTE-${body.routeRevision.id}`, site: body.site, item: body.item,
    routeRevision: body.routeRevision, nodes: routeNodes,
  };
  const workOperations = routeNodes.map((n) => ({
    id: `${productionOrderId}-OP-${n.key}`, version: '1', productionOrderId, nodeKey: n.key, name: n.name,
    routeRevision: { ...body.routeRevision }, plannedQuantity: { value: totalQty, uomId: body.plannedQuantity.uomId },
    predecessorOperationIds: n.predecessors.map((k) => `${productionOrderId}-OP-${k}`),
    state: 'created', scheduleAssignmentId: null,
  }));
  const productionFacts = { localOnly: true, productionOrderId, releaseKey: idempotencyKey, createdAt: releasedAtIso, routeSnapshot, workOperations };
  const request = { business: { businessDate: body.businessDate ?? releasedAtIso.slice(0, 10), reason: body.reason ?? '整单发布', payload: { draft: { id: d.id, expectedVersion: String(d.version) } } } };
  const lineInputs: FormalCtx['version'] = body.sourceAllocations.map((l, i) => ({
    lineNo: i + 1,
    clientLineKey: l.clientLineKey,
    sourceKind: l.sourceKind,
    sourceDraftLineId: randomUUID(),
    sourceOriginId: randomUUID(),
    salesOrderLineId: l.sourceKind === 'sales_order' ? l.salesOrderLine.id : null,
    stockReason: l.sourceKind === 'stock' ? l.stockIntent.reason : null,
    quantity: normalizeQtyText(l.quantity.value),
    uomId: l.quantity.uomId,
    lineDigest: hexOf(JSON.stringify(l)),
  }));
  // 订单分配与逐行映射在写快照前生成（同销售订单行合并为一条分配），使快照 result.sourceMappings
  // 与前端 readProductionPlanIntake 所需的逐行来源映射一致（落库行与快照共享同一批分配 id）。
  const allocBySol = new Map<string, { id: string; qtyMicro: bigint }>();
  for (const ln of lineInputs) {
    if (ln.sourceKind !== 'sales_order' || !ln.salesOrderLineId) continue;
    const q = qtyMicro(ln.quantity)!;
    const cur = allocBySol.get(ln.salesOrderLineId);
    if (cur) cur.qtyMicro += q;
    else allocBySol.set(ln.salesOrderLineId, { id: randomUUID(), qtyMicro: q });
  }
  for (const ln of lineInputs) {
    const allocId = ln.sourceKind === 'sales_order' && ln.salesOrderLineId ? allocBySol.get(ln.salesOrderLineId)!.id : null;
    ln.allocationId = allocId ?? undefined;
  }
  const sourceMappings = lineInputs.map((ln) => ({
    lineNo: ln.lineNo, clientLineKey: ln.clientLineKey, sourceKind: ln.sourceKind,
    sourceOriginId: ln.sourceOriginId, sourceDraftLineId: ln.sourceDraftLineId,
    salesOrderLineId: ln.salesOrderLineId, orderAllocationId: ln.allocationId ?? null,
    stockReason: ln.stockReason,
    sourceQuantity: { uomId: ln.uomId, value: normalizeQtyText(ln.quantity) },
    lineDigest: ln.lineDigest,
  }));
  const orderLineKey = resolveProductionOrderSalesLineKey(lineInputs);
  const result = {
    state: 'released', productionOrderId, sourceDraftId: d.id, sourceMappingCount: body.sourceAllocations.length,
    sourceMappings, sourceSnapshotDigest: '',
    salesOrderLineId: orderLineKey.salesOrderLineId, orderLineKeyBasis: orderLineKey.basis,
  };
  const baseSnapshot = { result, scopeBody, request, productionFacts };
  const snapshotDigest = hexOf(JSON.stringify(baseSnapshot));
  result.sourceSnapshotDigest = snapshotDigest;
  const snapshot = { result, scopeBody, request, productionFacts };
  const allocationPlan = [...allocBySol].map(([salesOrderLineId, v]) => ({ id: v.id, salesOrderLineId, qtyMicro: v.qtyMicro }));

  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set constraints all deferred').catch(() => {});
    const actorAccount = await resolveActorAccount(client, tenantId, actorEmployeeId);
    // 生产单号：PSO-<yyyymmdd>-NN（租户内唯一；冲突顺延）
    const datePart = compactDate(now);
    let orderNo = '';
    for (let n = 1; n <= 200; n++) {
      const cand = `PSO-${datePart}-${String(n).padStart(3, '0')}`;
      const hit = await client.query(`select 1 from production_order where tenant_id = $1 and site_id = $2 and order_no = $3`, [tenantId, body.site.id, cand]);
      if (!hit.rows[0]) { orderNo = cand; break; }
    }
    if (!orderNo) throw pageFail('ORDER_NO_EXHAUSTED', '当日生产单号已用尽', 409);

    // ① 命令回执
    const payloadDigest = hexOf(JSON.stringify({ draftId: d.id, rev: rev.id, approvalId: approval.id, idempotencyKey }));
    await client.query(
      `insert into command_receipt (id, tenant_id, created_at, row_version, command_code, idempotency_key, payload_digest, actor_id, outcome, completed_at)
       values ($1, $2, now(), 1, $3, $4, $5, $6, 'posted', now())`,
      [receiptId, tenantId, RELEASE_COMMAND_CODE, idempotencyKey, payloadDigest, actorAccount],
    );
    // ② 正式生产单（state=released）
    await client.query(
      `insert into production_order
         (id, tenant_id, site_id, order_no, item_id, spec_revision_id, route_revision_id, bom_revision_id,
          planned_qty, uom_id, due_at, priority, status, sales_order_line_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric, $10, $11::timestamptz, $12, 'released', $13)`,
      [productionOrderId, tenantId, body.site.id, orderNo, body.item.id, body.specRevision.id, body.routeRevision.id,
        body.bomRevision?.id ?? null, totalQty, body.plannedQuantity.uomId, body.dueAt, body.priority,
        orderLineKey.salesOrderLineId],
    );
    // ③ 发布账本
    await client.query(
      `insert into production_source_release
         (id, tenant_id, draft_id, draft_revision_id, approval_id, idempotency_key, production_order_id, order_no,
          receipt_id, snapshot_digest, snapshot, source_mapping_count, released_at, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, now(), $13)`,
      [releaseId, tenantId, d.id, rev.id, approval.id, idempotencyKey, productionOrderId, orderNo,
        receiptId, snapshotDigest, JSON.stringify(snapshot), lineInputs.length, actorEmployeeId],
    );
    for (const ln of lineInputs) {
      await client.query(
        `insert into production_source_release_line
           (id, tenant_id, release_id, line_no, client_line_key, source_kind, source_draft_line_id, source_origin_id,
            sales_order_line_id, order_allocation_id, stock_reason, source_quantity, uom_id, line_digest)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, null, $10, $11::numeric, $12, $13)`,
        [randomUUID(), tenantId, releaseId, ln.lineNo, ln.clientLineKey, ln.sourceKind, ln.sourceDraftLineId, ln.sourceOriginId,
          ln.salesOrderLineId, ln.stockReason, ln.quantity, ln.uomId, ln.lineDigest],
      );
    }
    // ④ 正式治理链 + 来源底表（同事务，失败整体回滚）
    const originCount = await writeFormalRelease(client, {
      tenantId, actorAccount, approvalId: approval.id, releasePolicyRevisionId,
      body, rev, draft: d, poId: productionOrderId, receiptId, releasedAtIso,
      version: lineInputs, snapshotDigest, allocationPlan,
    });
    // ⑤ 回写 order_allocation_id 到发布映射行
    for (const ln of lineInputs) {
      if (ln.allocationId) {
        await client.query(
          `update production_source_release_line set order_allocation_id = $3 where tenant_id = $1 and release_id = $2 and client_line_key = $4`,
          [tenantId, releaseId, ln.allocationId, ln.clientLineKey],
        );
      }
    }
    // ⑥ 草稿状态 approved → released：复用本命令回执（production.releaseOrder），CAS 改状态并写流转事件
    const lockDraft = await client.query<{ state: string }>(
      `select state from production_source_draft where tenant_id = $1 and id = $2 for update`, [tenantId, d.id],
    );
    const curDraftState = lockDraft.rows[0]?.state ?? d.state;
    await writeStateTransitionInTx(client, {
      tenantId, subjectKind: 'production_source_draft', objectId: d.id, docNo: d.draft_no,
      table: 'production_source_draft', statusColumn: 'state',
      fromState: curDraftState, toState: 'released', actorId: actorAccount,
      reason: `整单发布生产来源：生产单 ${orderNo}（同事务写正式生产单与来源底表）`, receiptId,
    });
    await client.query(`update production_source_draft set updated_at = now() where tenant_id = $1 and id = $2`, [tenantId, d.id]);
    await client.query(`update production_source_approval set state = 'consumed' where tenant_id = $1 and id = $2`, [tenantId, approval.id]);
    await client.query('commit');
    const inserted = await pool.query<ReleaseRow>(`select * from production_source_release where tenant_id = $1 and id = $2`, [tenantId, releaseId]);
    const out = await buildReleaseResult(pool, tenantId, inserted.rows[0], d, false);
    return { ...out, sourceOriginRows: originCount };
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

interface FormalCtx {
  tenantId: string;
  actorAccount: string;
  approvalId: string;
  releasePolicyRevisionId: string;
  body: SourceDraftBody;
  rev: RevisionRow;
  draft: DraftRow;
  poId: string;
  receiptId: string;
  releasedAtIso: string;
  snapshotDigest: string;
  allocationPlan: Array<{ id: string; salesOrderLineId: string; qtyMicro: bigint }>;
  version: Array<{
    lineNo: number; clientLineKey: string; sourceKind: string; sourceDraftLineId: string; sourceOriginId: string;
    salesOrderLineId: string | null; stockReason: string | null; quantity: string; uomId: string; lineDigest: string;
    allocationId?: string;
  }>;
}

/**
 * 同事务写入正式治理链（contract_schema/command → domain_draft 修订+行 → 依赖快照 → 校验报告 →
 * 独立批准绑定 → 物化声明 → 草稿转换 → 订单分配 → production_source_origin）。
 * 这些正式表在当前库全为 0 行且以复合外键成环，故统一在 `set constraints all deferred` 下写入。
 */
async function writeFormalRelease(client: PoolClient, p: FormalCtx): Promise<number> {
  const t = p.tenantId;
  const u = p.actorAccount;
  const body = p.body;
  const contentDigest = p.rev.content_digest;
  const contentJson = JSON.stringify(body);
  let srId: string;
  const scopeDigest = hexOf(JSON.stringify({ draftId: p.draft.id, rev: p.rev.id, lines: p.version.map((x) => [x.clientLineKey, x.quantity]) }));
  const schemaDigest = hexOf('production.plan.sources.schema.1');
  const manifestDigest = hexOf(SOURCE_CONTENT_CONTRACT_CODE + '.manifest.1');
  const inputWatermark = hexOf(JSON.stringify({ rev: p.rev.id, at: p.releasedAtIso }));
  const inputDigest = hexOf(contentJson + p.releasedAtIso);
  const releasedAt = new Date(p.releasedAtIso);
  const startedAt = new Date(releasedAt.getTime() - 1000).toISOString();
  const completedAt = releasedAt.toISOString();
  const validExpiresAt = new Date(releasedAt.getTime() + 24 * 3600 * 1000).toISOString();

  const crDraft = randomUUID();
  const crRelease = randomUUID();
  const bsId = randomUUID();
  const apprInstId = randomUUID();
  const domainDraftId = randomUUID();
  const domainRevId = randomUUID();
  const depId = randomUUID();
  const reportId = randomUUID();
  const bindingId = randomUUID();
  const claimId = randomUUID();
  const conversionId = randomUUID();

  // 契约模式修订幂等：同租户同 schema_code + schema_digest 已存在则复用（多次发布共用同一契约版本）
  const existingSr = await client.query<{ id: string }>(
    `select id::text as id from contract_schema_revision
      where tenant_id = $1 and schema_code = 'production.plan.sources' and schema_digest = $2 limit 1`,
    [t, schemaDigest],
  );
  if (existingSr.rows[0]) {
    srId = existingSr.rows[0].id;
  } else {
    srId = randomUUID();
    await client.query(
      `insert into contract_schema_revision
         (id, tenant_id, created_at, created_by, schema_code, schema_digest, dialect, schema_document,
          publisher_manifest_digest, validation_status, published_at, lifecycle_version)
       values ($1, $2, now(), $3, 'production.plan.sources', $4, 'json-schema-2020-12', '{"type":"object"}'::jsonb, $5, 'validated', now(), 1)`,
      [srId, t, u, schemaDigest, manifestDigest],
    );
  }
  await client.query(
    `insert into contract_command_revision
       (id, tenant_id, created_at, created_by, command_code, request_schema_id, response_schema_id, event_schema_id,
        manifest_digest, request_digest, status, lifecycle_version)
     values ($1, $2, now(), $3, 'production.order.createDraft', $4, $4, $4, $5, $6, 'active', 1),
            ($7, $2, now(), $3, $8, $4, $4, $4, $9, $10, 'active', 1)`,
    [crDraft, t, u, srId, hexOf(manifestDigest + p.rev.id), hexOf(contentDigest),
      crRelease, RELEASE_COMMAND_CODE, hexOf(manifestDigest + p.rev.id + ':release:' + p.receiptId), p.snapshotDigest],
  );
  await client.query(
    `insert into business_subject (id, tenant_id, created_at, row_version, subject_kind, object_id)
     values ($1, $2, now(), 1, 'production_order', $3)`,
    [bsId, t, p.poId],
  );
  await client.query(
    `insert into approval_instance
       (id, tenant_id, created_at, updated_at, row_version, requester_id, workflow_code, workflow_version, status,
        route_rule_revision_id, command_code, payload_digest, dependency_digest, subject_id)
     values ($1, $2, now(), now(), 1, $3, 'production.source.release', 1, 'approved', null, null, null, null, $4)`,
    [apprInstId, t, u, bsId],
  );
  // domain_draft ↔ domain_draft_revision 互相延迟引用，先插头再插修订
  await client.query(
    `insert into domain_draft (id, tenant_id, created_at, created_by, draft_kind, create_key, creator_id, current_revision_id, version, state, converted_receipt_id)
     values ($1, $2, now(), $3, 'production.order', $4, $3, $5, $6, 'converted', $7)`,
    [domainDraftId, t, u, `psd:${p.draft.draft_no}`, domainRevId, Number(p.draft.version), p.receiptId],
  );
  await client.query(
    `insert into domain_draft_revision
       (id, tenant_id, created_at, created_by, draft_id, revision_no, command_revision_id, schema_revision_id,
        previous_revision_id, payload, content_digest, legal_entity_id, business_date)
     values ($1, $2, now(), $3, $4, $5, $6, $7, null, $8::jsonb, $9, null, $10::date)`,
    [domainRevId, t, u, domainDraftId, Number(p.draft.version), crDraft, srId, contentJson, contentDigest,
      body.businessDate ?? p.releasedAtIso.slice(0, 10)],
  );
  for (const ln of p.version) {
    const line = body.sourceAllocations.find((x) => x.clientLineKey === ln.clientLineKey);
    await client.query(
      `insert into domain_draft_line
         (id, tenant_id, created_at, created_by, draft_revision_id, client_line_key, line_no, schema_revision_id, line_payload, line_digest, line_kind)
       values ($1, $2, now(), $3, $4, $5, $6, $7, $8::jsonb, $9, 'flat')`,
      [ln.sourceDraftLineId, t, u, domainRevId, ln.clientLineKey, ln.lineNo, srId, JSON.stringify(line), ln.lineDigest],
    );
  }
  await client.query(
    `insert into draft_dependency_snapshot
       (id, tenant_id, created_at, created_by, draft_revision_id, schema_manifest_digest, scope_digest, content_digest,
        input_watermark, status, expires_at, lifecycle_version)
     values ($1, $2, now(), $3, $4, $5, $6, $7, $8, 'valid', $9::timestamptz, 1)`,
    [depId, t, u, domainRevId, manifestDigest, scopeDigest, contentDigest, inputWatermark, validExpiresAt],
  );
  await client.query(
    `insert into draft_validation_report
       (id, tenant_id, created_at, created_by, draft_id, draft_revision_id, command_revision_id, schema_revision_id,
        policy_revision_id, dependency_snapshot_id, content_digest, scope_digest, schema_manifest_digest, input_digest,
        outcome, started_at, completed_at, expires_at, executor_actor_id, receipt_id, source_command_revision_id, target_schema_revision_id)
     values ($1, $2, now(), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'passed',
             $14::timestamptz, $15::timestamptz, $16::timestamptz, $3, $17, $18, $7)`,
    [reportId, t, u, domainDraftId, domainRevId, crRelease, srId, p.releasePolicyRevisionId, depId,
      contentDigest, scopeDigest, manifestDigest, inputDigest, startedAt, completedAt, validExpiresAt, p.receiptId, crDraft],
  );
  await client.query(
    `insert into approval_command_binding
       (id, tenant_id, created_at, created_by, approval_id, command_revision_id, draft_revision_id, dependency_snapshot_id,
        content_digest, scope_digest, starts_at, expires_at, state, validation_report_id, validation_outcome, lifecycle_version)
     values ($1, $2, now(), $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::timestamptz, 'consumed', $12, 'passed', 1)`,
    [bindingId, t, u, apprInstId, crRelease, domainRevId, depId, contentDigest, scopeDigest, startedAt, p.releasedAtIso, reportId],
  );
  // 物化声明 ↔ 转换 互相延迟引用
  await client.query(
    `insert into draft_materialization_claim
       (id, tenant_id, created_at, created_by, draft_id, draft_revision_id, formal_subject_id, receipt_id, converted_at,
        conversion_kind, ordinary_conversion_id, bundle_conversion_id, bundle_revision_id, bundle_member_id)
     values ($1, $2, now(), $3, $4, $5, $6, $7, $8::timestamptz, 'ordinary', $9, null, null, null)`,
    [claimId, t, u, domainDraftId, domainRevId, bsId, p.receiptId, completedAt, conversionId],
  );
  await client.query(
    `insert into draft_conversion
       (id, tenant_id, created_at, created_by, draft_id, draft_revision_id, command_revision_id, approval_binding_id,
        dependency_snapshot_id, formal_subject_id, receipt_id, converted_at, validation_report_id, validation_outcome,
        materialization_claim_id)
     values ($1, $2, now(), $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12, 'passed', $13)`,
    [conversionId, t, u, domainDraftId, domainRevId, crRelease, bindingId, depId, bsId, p.receiptId, completedAt, reportId, claimId],
  );

  // 同一订单行在本单多行出现时合并为一个 order_allocation（allocated_qty = 合计）；
  // 分配 id 取自快照前生成的 allocationPlan，保证落库行与快照 result.sourceMappings 一致。
  for (const alloc of p.allocationPlan) {
    await client.query(
      `insert into order_allocation (id, tenant_id, created_at, updated_at, row_version, sales_order_line_id, production_order_id, allocated_qty, uom_id)
       values ($1, $2, now(), now(), 1, $3, $4, $5::numeric, $6)`,
      [alloc.id, t, alloc.salesOrderLineId, p.poId, microToDecimal(alloc.qtyMicro), body.plannedQuantity.uomId],
    );
  }
  for (const ln of p.version) {
    const allocId = ln.sourceKind === 'sales_order' && ln.salesOrderLineId
      ? (p.allocationPlan.find((a) => a.salesOrderLineId === ln.salesOrderLineId)?.id ?? null)
      : null;
    ln.allocationId = allocId ?? undefined;
    await client.query(
      `insert into production_source_origin
         (id, tenant_id, created_at, created_by, production_order_id, conversion_id, formal_subject_id,
          source_draft_revision_id, source_draft_line_id, source_schema_revision_id, client_line_key, source_kind,
          sales_order_line_id, order_allocation_id, approval_binding_id, source_quantity, uom_id,
          source_line_digest, source_scope_digest, receipt_id, command_revision_id, release_policy_revision_id, stock_reason)
       values ($1, $2, now(), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::numeric, $16, $17, $18, $19, $20, $21, $22)`,
      [ln.sourceOriginId, t, u, p.poId, conversionId, bsId, domainRevId, ln.sourceDraftLineId, srId, ln.clientLineKey,
        ln.sourceKind, ln.salesOrderLineId, allocId, bindingId, ln.quantity, ln.uomId, ln.lineDigest, scopeDigest,
        p.receiptId, crRelease, p.releasePolicyRevisionId, ln.stockReason],
    );
  }
  return p.version.length;
}

export interface IntakeCheck { key: string; label: string; passed: boolean }

export interface IntakeView {
  asOf: string;
  ontology: 'productionSourceRelease';
  status: 'confirmed' | 'unreleased' | 'missing';
  confirmed: boolean;
  draft: DraftResultView | null;
  approval: ApprovalResultView | null;
  release: Record<string, unknown> | null;
  sourceMappings: Array<Record<string, unknown>>;
  operations: Array<{ id: string; key: string; name: string; plannedQuantity: PlanQuantity; predecessors: string[] }>;
  validation: { passed: boolean; checks: IntakeCheck[]; issues: string[] };
  source: Record<string, unknown> | null;
  note: string;
}

function buildIntakeSource(r: ReleaseRow) {
  const snap = r.snapshot ?? {};
  const result = snap.result ?? {};
  const request = snap.request ?? {};
  const productionFacts = snap.productionFacts ?? null;
  const completedAt = new Date(r.released_at).toISOString();
  return {
    permissions: { read: true },
    pending: null,
    released: {
      result, scopeBody: snap.scopeBody ?? {}, request, idempotencyKey: r.idempotency_key, productionFacts,
    },
    history: [{ id: r.receipt_id, commandCode: RELEASE_COMMAND_CODE, idempotencyKey: r.idempotency_key, completedAt, result, request }],
  };
}

/** 2b 读取端点：服务端等价快照（status/工序/sourceMappings/校验结果）。 */
export async function getIntakeView(pool: Pool, tenantId: string, opts: { draftKey?: string } = {}): Promise<IntakeView> {
  const asOf = new Date().toISOString();
  let draft: DraftRow | null = null;
  if (opts.draftKey) {
    draft = await requireDraft(pool, tenantId, opts.draftKey);
  } else {
    const r = await pool.query<DraftRow>(
      `select d.* from production_source_release r
         join production_source_draft d on d.id = r.draft_id and d.tenant_id = r.tenant_id
        where r.tenant_id = $1 order by r.released_at desc limit 1`, [tenantId]);
    draft = r.rows[0] ?? null;
    if (!draft) {
      const d2 = await pool.query<DraftRow>(`select * from production_source_draft where tenant_id = $1 order by updated_at desc limit 1`, [tenantId]);
      draft = d2.rows[0] ?? null;
    }
  }
  if (!draft) {
    return {
      asOf, ontology: 'productionSourceRelease', status: 'missing', confirmed: false,
      draft: null, approval: null, release: null, sourceMappings: [], operations: [],
      validation: { passed: false, checks: [{ key: 'draft', label: '服务端存在生产来源草稿或发布记录', passed: false }], issues: [] },
      source: null,
      note: '服务端尚无生产来源草稿与已发布来源记录：本页保持 missing，不编造已发布来源。',
    };
  }
  const rev = await loadRevision(pool, tenantId, draft.current_revision_id);
  const draftViewData: DraftResultView = {
    id: draft.id, draftNo: draft.draft_no, state: draft.state, version: Number(draft.version),
    currentRevisionId: draft.current_revision_id, revisionNo: rev.revision_no, contentDigest: rev.content_digest,
    author: { id: draft.created_by, code: '', name: '' }, createdAt: new Date(draft.created_at).toISOString(),
    updatedAt: new Date(draft.updated_at).toISOString(), body: rev.body,
  };
  const apprRow = await pool.query<ApprovalRow>(
    `select * from production_source_approval where tenant_id = $1 and draft_id = $2 order by approved_at desc limit 1`, [tenantId, draft.id]);
  const ar = apprRow.rows[0];
  const approval: ApprovalResultView | null = ar ? {
    id: ar.id, draftId: ar.draft_id, draftRevisionId: ar.draft_revision_id, draftVersion: Number(ar.draft_version),
    contentDigest: ar.content_digest, approvedBy: { id: ar.approved_by, name: '', code: '' },
    approvedAt: new Date(ar.approved_at).toISOString(), validFrom: new Date(ar.valid_from).toISOString(),
    validUntil: new Date(ar.valid_until).toISOString(), state: ar.state,
  } : null;
  const release = await loadReleaseByDraft(pool, tenantId, draft.id);
  if (!release) {
    const issues: string[] = [];
    try { await validateDraftBody(pool, tenantId, rev.body); } catch (e: any) { issues.push(String(e?.message || e)); }
    const checks: IntakeCheck[] = [
      { key: 'draftRevision', label: '草稿修订与内容摘要存在', passed: HEX64_RE.test(rev.content_digest) },
      { key: 'approval', label: '已有与本稿修订匹配的独立批准', passed: !!approval && approval.draftRevisionId === rev.id && approval.state === 'active' },
      { key: 'release', label: '整单发布已完成（正式生产单与来源行已落库）', passed: false },
    ];
    const source = { permissions: { read: true }, pending: null, released: null, history: [] };
    return {
      asOf, ontology: 'productionSourceRelease', status: 'unreleased', confirmed: false,
      draft: draftViewData, approval, release: null, sourceMappings: [], operations: [],
      validation: { passed: false, checks, issues }, source,
      note: draft.state === 'approved'
        ? `草稿 ${draft.draft_no} 第 ${draft.version} 版已获独立批准，尚未整单发布；未发布不产生生产单与来源追溯，本页不显示 confirmed。`
        : `草稿 ${draft.draft_no} 第 ${draft.version} 版已保存但未获独立批准；保存草稿不代表已发布。`,
    };
  }
  const lines = await loadReleaseLines(pool, tenantId, release.id);
  const sourceMappings = lines.map(lineView);
  const facts = release.snapshot?.productionFacts ?? {};
  const operations = (Array.isArray(facts.workOperations) ? facts.workOperations : []).map((op: any) => ({
    id: String(op.id), key: String(op.nodeKey), name: String(op.name),
    plannedQuantity: { value: String(op.plannedQuantity?.value ?? ''), uomId: String(op.plannedQuantity?.uomId ?? '') },
    predecessors: Array.isArray(op.predecessorOperationIds) ? op.predecessorOperationIds.map(String) : [],
  }));
  const originRow = await pool.query<{ c: string }>(
    `select count(*)::text as c from production_source_origin where tenant_id = $1 and production_order_id = $2`,
    [tenantId, release.production_order_id]);
  const originCount = Number(originRow.rows[0]?.c ?? 0);
  const resultObj = release.snapshot?.result ?? {};
  const checks: IntakeCheck[] = [
    { key: 'releaseReceipt', label: '发布回执/原请求与快照一致', passed: HEX64_RE.test(release.snapshot_digest) && resultObj.state === 'released' },
    { key: 'sourceMappings', label: '逐行来源映射与草稿原行一一对应', passed: lines.length === release.source_mapping_count && lines.length === (resultObj.sourceMappingCount ?? -1) },
    { key: 'operations', label: '生产单工序由原路线生成', passed: operations.length > 0 },
    { key: 'originRows', label: '正式来源底表 production_source_origin 有该单来源行', passed: originCount === lines.length },
  ];
  const passed = checks.every((c) => c.passed);
  return {
    asOf, ontology: 'productionSourceRelease', status: 'confirmed', confirmed: true,
    draft: draftViewData, approval,
    release: {
      id: release.id, draftId: release.draft_id, draftRevisionId: release.draft_revision_id, approvalId: release.approval_id,
      idempotencyKey: release.idempotency_key, productionOrderId: release.production_order_id, productionOrderNo: release.order_no,
      receiptId: release.receipt_id, snapshotDigest: release.snapshot_digest, sourceMappingCount: release.source_mapping_count,
      releasedAt: new Date(release.released_at).toISOString(), sourceOriginRows: originCount,
      salesOrderLineId: resultObj.salesOrderLineId ?? null, orderLineKeyBasis: resultObj.orderLineKeyBasis ?? 'legacy',
    },
    sourceMappings, operations,
    validation: { passed, checks, issues: [] },
    source: buildIntakeSource(release),
    note: `生产单 ${release.order_no} 已按独立批准整单发布：来源行 ${lines.length} 条写入 production_source_origin ${originCount} 行，工序 ${operations.length} 道；服务端读取 confirmed，不依赖浏览器本地快照。`,
  };
}

/** 草稿列表（供页面/排查）。 */
export async function listSourceDrafts(pool: Pool, tenantId: string): Promise<Record<string, unknown>> {
  const rows = await pool.query<DraftRow & { content_digest: string; revision_no: number }>(
    `select d.*, r.content_digest, r.revision_no
       from production_source_draft d
       join production_source_draft_revision r on r.id = d.current_revision_id and r.tenant_id = d.tenant_id
      where d.tenant_id = $1
      order by d.updated_at desc, d.draft_no asc
      limit 200`, [tenantId]);
  const items = rows.rows.map((d) => ({
    id: d.id, draftNo: d.draft_no, state: d.state, version: Number(d.version), revisionNo: d.revision_no,
    currentRevisionId: d.current_revision_id, contentDigest: d.content_digest,
    createdAt: new Date(d.created_at).toISOString(), updatedAt: new Date(d.updated_at).toISOString(),
  }));
  return { items, total: items.length, note: '生产来源草稿（服务端账本 production_source_draft）；发布走独立批准 + 整单发布。' };
}
