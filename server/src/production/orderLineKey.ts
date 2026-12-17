/**
 * production/orderLineKey.ts —— D03 承接键断点补挂（P-01 / P-02 / D-83）
 *
 * 三条承接键，新流转必须写键、缺失拒绝；历史弱关联只读标注不回填（不改历史行）：
 *   P-01 订单行→工单：production_order.sales_order_line_id（0024）
 *        · 仅一个订单行来源（可含备库行）→ 写该订单行；
 *        · 多个不同订单行来源 → 列置空（不伪造单一来源），逐行映射由 production_source_origin 承载；
 *        · 纯备库来源 → 列置空（无订单行来源）；
 *        · 历史 39,035 行保持 null，其中 order_no 与销售订单同号 8,198 行只是弱关联。
 *   P-02 请购行→采购行：purchase_order_line.request_line_id（列/FK 已有，0024 只固化语义）
 *        · 新流转采购行必填 request_line_id，且须指向同租户请购行；物料/单位须与请购行一致；
 *        · 缺失 → REQUEST_LINE_REQUIRED；不存在 → REQUEST_LINE_NOT_FOUND；不一致 → REQUEST_LINE_MISMATCH。
 *   D-83 领料单值域与工单键：material_requisition(_line) CHECK（0024 校验存量 + raw_status 映射）
 *        · raw_status 01–05 ↔ status pending/approved/rejected/issued/purchasing；
 *        · 头 status 由行组成推导：行全同 = 该值，多值并存 = mixed；
 *        · 新流转领料行必填 production_order_id（REQUISITION_ORDER_KEY_REQUIRED），历史 9,407 行缺键只读登记。
 */

import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { pageFail } from '../page/page-support.js';

type Db = Pool | PoolClient;

// ── P-01 订单行→工单 ────────────────────────────────────────────────────────

export type ProductionOrderSourceBasis = 'sales_order_single' | 'sales_order_multi' | 'stock_only';

export interface ProductionOrderSourceKey {
  /** 写入 production_order.sales_order_line_id 的值；多订单行/纯备库为 null。 */
  salesOrderLineId: string | null;
  basis: ProductionOrderSourceBasis;
  /** 来源中出现的全部不同订单行（按出现顺序去重），供审计与页面说明。 */
  distinctSalesOrderLineIds: string[];
}

/**
 * 由发布来源行（production_source_release_line 口径）计算工单主承接键。
 * 传入行必须带 sourceKind 与 salesOrderLineId；sales_order 行缺 key 直接拒绝（不静默降级为 null）。
 */
export function resolveProductionOrderSalesLineKey(
  lines: Array<{ sourceKind: string; salesOrderLineId?: string | null }>,
): ProductionOrderSourceKey {
  const seen: string[] = [];
  for (const ln of lines) {
    if (ln.sourceKind === 'sales_order') {
      const id = (ln.salesOrderLineId ?? '').trim();
      if (!id) throw pageFail('SOURCE_ORDER_LINE_KEY_REQUIRED', '销售订单来源行缺少 salesOrderLineId，不能写工单承接键', 400);
      if (!seen.includes(id)) seen.push(id);
    }
  }
  if (seen.length === 1) return { salesOrderLineId: seen[0], basis: 'sales_order_single', distinctSalesOrderLineIds: seen };
  if (seen.length > 1) return { salesOrderLineId: null, basis: 'sales_order_multi', distinctSalesOrderLineIds: seen };
  return { salesOrderLineId: null, basis: 'stock_only', distinctSalesOrderLineIds: [] };
}

// ── P-02 请购行→采购行 ──────────────────────────────────────────────────────

export interface PurchaseRequestLineRow {
  id: string;
  itemId: string;
  uomId: string;
  quantity: string;
  productionOrderId: string | null;
}

export async function assertPurchaseLineRequestKey(
  db: Db, tenantId: string, requestLineId: string | null | undefined,
): Promise<PurchaseRequestLineRow> {
  const id = (requestLineId ?? '').trim();
  if (!id) throw pageFail('REQUEST_LINE_REQUIRED', '新流转采购行必须带请购行承接键 request_line_id', 400);
  const r = await db.query<{ id: string; item_id: string; uom_id: string; quantity: string; production_order_id: string | null }>(
    `select id::text id, item_id::text item_id, uom_id::text uom_id, quantity::text quantity,
            production_order_id::text production_order_id
       from purchase_request_line where tenant_id = $1 and id = $2`,
    [tenantId, id],
  );
  const row = r.rows[0];
  if (!row) throw pageFail('REQUEST_LINE_NOT_FOUND', `请购行不存在：${id}`, 400);
  return {
    id: row.id, itemId: row.item_id, uomId: row.uom_id, quantity: row.quantity,
    productionOrderId: row.production_order_id ?? null,
  };
}

/** D04 P-02 补充：真实领料申请行来源（material_requisition_line）。 */
export interface PurchaseRequisitionLineRow {
  id: string;
  itemId: string;
  uomId: string | null;
  status: string | null;
  productionOrderId: string | null;
}

export async function assertPurchaseLineRequisitionKey(
  db: Db, tenantId: string, requisitionLineId: string | null | undefined,
): Promise<PurchaseRequisitionLineRow> {
  const id = (requisitionLineId ?? '').trim();
  if (!id) throw pageFail('REQUISITION_LINE_REQUIRED', '新流转采购行必须带领料申请行承接键 material_requisition_line_id', 400);
  const r = await db.query<{ id: string; item_id: string | null; uom_id: string | null; status: string | null; production_order_id: string | null }>(
    `select id::text id, item_id::text item_id, uom_id::text uom_id, status, production_order_id::text production_order_id
       from material_requisition_line where tenant_id = $1 and id = $2`,
    [tenantId, id],
  );
  const row = r.rows[0];
  if (!row) throw pageFail('REQUISITION_LINE_NOT_FOUND', `领料申请行不存在：${id}`, 400);
  return {
    id: row.id, itemId: row.item_id ?? '', uomId: row.uom_id, status: row.status,
    productionOrderId: row.production_order_id ?? null,
  };
}

export interface CreatePurchaseOrderLineInput {
  tenantId: string;
  purchaseOrderId: string;
  lineNo: number;
  requestLineId: string | null | undefined;
  /** D04：新流转可直接承接领料申请行（material_requisition_line）；与 requestLineId 至少给一个。 */
  materialRequisitionLineId?: string | null;
  itemId: string;
  quantity: string;
  uomId: string;
  dueOn: string;
  purpose: 'production' | 'maintenance' | 'office' | 'other';
  specMatch: 'item_only' | 'exact_revision';
  specRevisionId?: string | null;
}

export interface CreatedPurchaseOrderLine {
  id: string;
  requestLineId: string | null;
  materialRequisitionLineId: string | null;
  itemId: string;
  quantity: string;
  uomId: string;
}

/** 新流转采购行写入口：请购行/领料申请行两个承接键至少一个；给谁就校验谁（物料/单位一致）。 */
export async function createPurchaseOrderLine(
  db: Db, input: CreatePurchaseOrderLineInput,
): Promise<CreatedPurchaseOrderLine> {
  const reqRaw = (input.requestLineId ?? '').trim();
  const mrlRaw = (input.materialRequisitionLineId ?? '').trim();
  if (!reqRaw && !mrlRaw) {
    throw pageFail('REQUEST_LINE_REQUIRED', '新流转采购行必须带请购行承接键 request_line_id 或领料申请行承接键 material_requisition_line_id', 400);
  }
  const req = reqRaw ? await assertPurchaseLineRequestKey(db, input.tenantId, reqRaw) : null;
  const mrl = mrlRaw ? await assertPurchaseLineRequisitionKey(db, input.tenantId, mrlRaw) : null;
  const qty = Number(input.quantity);
  if (!Number.isFinite(qty) || qty <= 0) throw pageFail('INVALID_FIELD', '采购行数量须大于 0', 400);
  if (req && req.itemId !== input.itemId) {
    throw pageFail('REQUEST_LINE_MISMATCH', `采购行物料（${input.itemId}）与请购行物料（${req.itemId}）不一致`, 400);
  }
  if (req && req.uomId !== input.uomId) {
    throw pageFail('REQUEST_LINE_MISMATCH', `采购行单位（${input.uomId}）与请购行单位（${req.uomId}）不一致`, 400);
  }
  if (mrl && mrl.itemId !== input.itemId) {
    throw pageFail('REQUISITION_LINE_MISMATCH', `采购行物料（${input.itemId}）与领料申请行物料（${mrl.itemId}）不一致`, 400);
  }
  if (mrl && mrl.uomId && mrl.uomId !== input.uomId) {
    throw pageFail('REQUISITION_LINE_MISMATCH', `采购行单位（${input.uomId}）与领料申请行单位（${mrl.uomId}）不一致`, 400);
  }
  if (input.specMatch === 'exact_revision' && !input.specRevisionId) {
    throw pageFail('INVALID_FIELD', 'spec_match=exact_revision 时 spec_revision_id 必填', 400);
  }
  if (input.specMatch === 'item_only' && input.specRevisionId) {
    throw pageFail('INVALID_FIELD', 'spec_match=item_only 时 spec_revision_id 必须为空', 400);
  }
  const id = randomUUID();
  if (mrl) {
    await db.query(
      `insert into purchase_order_line
         (id, tenant_id, purchase_order_id, line_no, request_line_id, material_requisition_line_id, item_id,
          quantity, uom_id, due_on, price_state, purpose, spec_match, spec_revision_id, row_version)
       values ($1, $2, $3, $4, $5, $6, $7, $8::numeric, $9, $10::date, 'pending', $11, $12, $13, 1)`,
      [id, input.tenantId, input.purchaseOrderId, input.lineNo, req?.id ?? null, mrl.id, input.itemId,
        input.quantity, input.uomId, input.dueOn, input.purpose, input.specMatch, input.specRevisionId ?? null],
    );
  } else {
    await db.query(
      `insert into purchase_order_line
         (id, tenant_id, purchase_order_id, line_no, request_line_id, item_id, quantity, uom_id, due_on,
          price_state, purpose, spec_match, spec_revision_id, row_version)
       values ($1, $2, $3, $4, $5, $6, $7::numeric, $8, $9::date, 'pending', $10, $11, $12, 1)`,
      [id, input.tenantId, input.purchaseOrderId, input.lineNo, req?.id ?? null, input.itemId, input.quantity, input.uomId,
        input.dueOn, input.purpose, input.specMatch, input.specRevisionId ?? null],
    );
  }
  return {
    id, requestLineId: req?.id ?? null, materialRequisitionLineId: mrl?.id ?? null,
    itemId: input.itemId, quantity: input.quantity, uomId: input.uomId,
  };
}

// ── D-83 领料单值域与工单键 ─────────────────────────────────────────────────

export const MATERIAL_REQUISITION_HEAD_STATUSES = ['pending', 'approved', 'rejected', 'issued', 'purchasing', 'mixed'] as const;
export const MATERIAL_REQUISITION_LINE_STATUSES = ['pending', 'approved', 'rejected', 'issued', 'purchasing'] as const;
export type MaterialRequisitionHeadStatus = (typeof MATERIAL_REQUISITION_HEAD_STATUSES)[number];
export type MaterialRequisitionLineStatus = (typeof MATERIAL_REQUISITION_LINE_STATUSES)[number];

/** 老系统原码 01–05 → 聚合行状态（与 0024 raw_status_map CHECK 一致）。 */
export const RAW_STATUS_TO_STATUS: Readonly<Record<string, MaterialRequisitionLineStatus>> = Object.freeze({
  '01': 'pending', '02': 'approved', '03': 'rejected', '04': 'issued', '05': 'purchasing',
});

/** 头状态由行组成推导：行全同 = 该值；多值并存 = mixed；空行集拒绝。 */
export function deriveMaterialRequisitionHeadStatus(lineStatuses: string[]): MaterialRequisitionHeadStatus {
  if (lineStatuses.length === 0) throw pageFail('REQUISITION_EMPTY_LINES', '领料单没有行，无法推导头状态', 400);
  const distinct = new Set<string>();
  for (const s of lineStatuses) {
    if (!(MATERIAL_REQUISITION_LINE_STATUSES as readonly string[]).includes(s)) {
      throw pageFail('INVALID_STATUS', `领料行状态越界：${s}`, 400);
    }
    distinct.add(s);
  }
  if (distinct.size > 1) return 'mixed';
  return [...distinct][0] as MaterialRequisitionLineStatus;
}

/** 校验 raw_status/status 取值与映射一致；返回可写入的一对值（raw 为空时按 status 写入且 raw 置空保留历史口径）。 */
export function resolveMaterialRequisitionLineStatus(
  rawStatus: string | null | undefined, status?: string | null,
): { status: MaterialRequisitionLineStatus; rawStatus: string | null } {
  const raw = (rawStatus ?? '').trim();
  if (!raw) {
    if (!status || !(MATERIAL_REQUISITION_LINE_STATUSES as readonly string[]).includes(status)) {
      throw pageFail('INVALID_STATUS', `领料行状态越界：${status ?? ''}`, 400);
    }
    return { status: status as MaterialRequisitionLineStatus, rawStatus: null };
  }
  const mapped = RAW_STATUS_TO_STATUS[raw];
  if (!mapped) throw pageFail('INVALID_RAW_STATUS', `领料行原码越界：${raw}（只允许 01–05）`, 400);
  if (status && status !== mapped) {
    throw pageFail('RAW_STATUS_MISMATCH', `领料行原码 ${raw} 对应 ${mapped}，与给定 status=${status} 不一致`, 400);
  }
  return { status: mapped, rawStatus: raw };
}

export interface CreateMaterialRequisitionLineInput {
  tenantId: string;
  requisitionId: string;
  lineNo: number;
  itemId: string;
  requestedQty: string;
  uomId?: string | null;
  productionOrderId: string | null | undefined;
  rawStatus?: string | null;
  status?: string | null;
  purpose?: string | null;
}

export interface CreatedMaterialRequisitionLine {
  id: string;
  productionOrderId: string;
  status: MaterialRequisitionLineStatus;
  rawStatus: string | null;
}

/** 新流转领料行写入口：production_order_id 必填且工单存在；状态走值域与 raw_status 映射。 */
export async function createMaterialRequisitionLine(
  db: Db, input: CreateMaterialRequisitionLineInput,
): Promise<CreatedMaterialRequisitionLine> {
  const orderId = (input.productionOrderId ?? '').trim();
  if (!orderId) throw pageFail('REQUISITION_ORDER_KEY_REQUIRED', '新流转领料行必须带工单承接键 production_order_id', 400);
  const po = await db.query(`select 1 from production_order where tenant_id = $1 and id = $2`, [input.tenantId, orderId]);
  if (!po.rows[0]) throw pageFail('REQUISITION_ORDER_NOT_FOUND', `工单不存在：${orderId}`, 400);
  const qty = Number(input.requestedQty);
  if (!Number.isFinite(qty) || qty <= 0) throw pageFail('INVALID_FIELD', '领料行需求数量须大于 0', 400);
  const st = resolveMaterialRequisitionLineStatus(input.rawStatus ?? '01', input.status);
  const id = randomUUID();
  await db.query(
    `insert into material_requisition_line
       (id, tenant_id, requisition_id, line_no, item_id, requested_qty, uom_id, status, raw_status,
        production_order_id, purpose, row_version)
     values ($1, $2, $3, $4, $5, $6::numeric, $7, $8, $9, $10, $11, 1)`,
    [id, input.tenantId, input.requisitionId, input.lineNo, input.itemId, input.requestedQty, input.uomId ?? null,
      st.status, st.rawStatus, orderId, input.purpose ?? null],
  );
  return { id, productionOrderId: orderId, status: st.status, rawStatus: st.rawStatus };
}

// ── 键补齐率复核（只读） ────────────────────────────────────────────────────

export interface OrderLineKeyAudit {
  productionOrder: { total: number; keyed: number; weakSameOrderNo: number; unkeyed: number };
  purchaseOrderLine: { total: number; keyed: number; unkeyed: number };
  requisitionLine: { total: number; keyed: number; unkeyed: number };
  requisitionHead: { total: number; mixed: number; compositionExceptions: number };
}

/** 键补齐率复核（只读，不改任何表）：供 evidence 与单测复用。 */
export async function auditOrderLineKeys(db: Db, tenantId: string): Promise<OrderLineKeyAudit> {
  const po = await db.query<{ total: string; keyed: string; weak: string }>(
    `select count(*)::text total,
            count(*) filter (where p.sales_order_line_id is not null)::text keyed,
            count(*) filter (where p.sales_order_line_id is null
              and exists (select 1 from sales_order o where o.tenant_id = p.tenant_id and o.order_no = p.order_no))::text weak
       from production_order p where p.tenant_id = $1`, [tenantId]);
  const pol = await db.query<{ total: string; keyed: string }>(
    `select count(*)::text total, count(*) filter (where request_line_id is not null)::text keyed
       from purchase_order_line where tenant_id = $1`, [tenantId]);
  const mrl = await db.query<{ total: string; keyed: string }>(
    `select count(*)::text total, count(*) filter (where production_order_id is not null)::text keyed
       from material_requisition_line where tenant_id = $1`, [tenantId]);
  const head = await db.query<{ total: string; mixed: string; bad: string }>(
    `with comp as (
       select r.id, r.status,
              count(distinct l.status)::int d,
              min(l.status) mn
         from material_requisition r
         join material_requisition_line l on l.requisition_id = r.id and l.tenant_id = r.tenant_id
        where r.tenant_id = $1
        group by r.id, r.status
     )
     select (select count(*) from material_requisition where tenant_id = $1)::text total,
            count(*) filter (where status = 'mixed')::text mixed,
            count(*) filter (where (d = 1 and status <> mn) or (d > 1 and status <> 'mixed'))::text bad
       from comp`, [tenantId]);
  const p = po.rows[0] ?? { total: '0', keyed: '0', weak: '0' };
  const g = pol.rows[0] ?? { total: '0', keyed: '0' };
  const r = mrl.rows[0] ?? { total: '0', keyed: '0' };
  const h = head.rows[0] ?? { total: '0', mixed: '0', bad: '0' };
  return {
    productionOrder: {
      total: Number(p.total), keyed: Number(p.keyed), weakSameOrderNo: Number(p.weak),
      unkeyed: Number(p.total) - Number(p.keyed),
    },
    purchaseOrderLine: { total: Number(g.total), keyed: Number(g.keyed), unkeyed: Number(g.total) - Number(g.keyed) },
    requisitionLine: { total: Number(r.total), keyed: Number(r.keyed), unkeyed: Number(r.total) - Number(r.keyed) },
    requisitionHead: { total: Number(h.total), mixed: Number(h.mixed), compositionExceptions: Number(h.bad) },
  };
}
