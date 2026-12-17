/**
 * anchorAttribution.ts —— D02 锚点工时与收货补挂（D-81 / D-82 / D-84 / D-89 / D-91）
 *
 * 纪律（Q0 已确认口径）：
 *   1) 锚点工单 / 空壳工单 / 锚点销售订单 / 悬空 legacy_anchor / 零工时工人行：
 *      业务确认旧源前只读登记（不改原行、不删、不重派生）。
 *   2) planned 收货单缺 purchase_order_line_id 的行：
 *      逐行按老库 clrkdnr.cgdh（形如 `<采购单号#采购数量=采购行号>`）核对：
 *      - 采购单存在、采购行存在、物料编码与老库 cldm 一致、收货数量与老库 sl 一致 → 唯一有据，补挂；
 *      - 无 cgdh / 老库无行 / 单不存在 / 行不存在 / 物料或数量不一致 / 多候选 → 进欠账清单，不编来源；
 *      - 写入前备份 data_carry_backup 原值/目标值，单事务 + 复核计数，失败整体回滚。
 *   3) 全程可重跑幂等：重复执行不产生重复备份、不重复涨 row_version。
 */
import type { Pool, PoolClient } from 'pg';

type Q = Pool | PoolClient;

export const RECEIPT_LINK_CARRY_KEY = 'D82-planned-receipt-link-v1';
export const ANCHOR_DISPOSITION =
  '只读登记：业务确认旧源后再补挂；确认前不修改、不删除、不重派生原行';

export type UnmatchedReason =
  | 'no_legacy_ref'
  | 'no_legacy_doc'
  | 'no_cgdh'
  | 'bad_cgdh'
  | 'no_po'
  | 'no_line'
  | 'ambiguous'
  | 'item_diff'
  | 'qty_ref_diff';

export interface PlannedReceiptLinkCandidate {
  receiptLineId: string;
  legacyRef: string;
  legacyKey: string;
  purchaseOrderId: string;
  purchaseOrderLineId: string;
  orderNo: string;
  lineNo: number;
  legacyItemCode: string;
  itemCode: string;
  legacyQty: string;
  newPoLineQty: string;
  qtyDiffers: boolean;
}

export interface PlannedReceiptLinkUnmatched {
  receiptLineId: string;
  legacyRef: string;
  reason: UnmatchedReason;
  detail?: string;
}

export interface PlannedReceiptLinkPlan {
  tenantId: string;
  plannedTotal: number;
  plannedLinked: number;
  plannedMissing: number;
  unplannedTotal: number;
  unplannedMissing: number;
  unplannedWithException: number;
  matched: PlannedReceiptLinkCandidate[];
  unmatched: PlannedReceiptLinkUnmatched[];
  reasonCounts: Record<string, number>;
}

interface ReceiptLineRow {
  id: string;
  ref: string;
  receipt_id: string;
  line_no: number;
  received_qty: string;
}

const LEGACY_REF_PREFIX = 'LEGACY:clrkdnr:';
const CGDH_RE = /^<([^#<>]+)#([0-9]+(?:\.[0-9]+)?)=([0-9]+)>$/;

/**
 * 只读计算：planned 收货行缺采购行来源的逐行核对计划（不写库）。
 * 有据（唯一匹配）进 matched，其余进 unmatched 并给原因；unplanned 缺来源单列（合法暂收，不补挂）。
 */
export async function computePlannedReceiptLinkPlan(db: Q, tenantId: string): Promise<PlannedReceiptLinkPlan> {
  const modeStats = await db.query<{ mode: string; total: string; linked: string; missing: string; with_exc: string }>(
    `select r.receipt_mode mode,
            count(*)::text total,
            count(*) filter (where l.purchase_order_line_id is not null)::text linked,
            count(*) filter (where l.purchase_order_line_id is null)::text missing,
            count(*) filter (where l.purchase_order_line_id is null and r.exception_permission_id is not null)::text with_exc
       from goods_receipt_line l
       join goods_receipt r on r.id = l.receipt_id and r.tenant_id = l.tenant_id
      where l.tenant_id = $1
      group by r.receipt_mode`,
    [tenantId],
  );
  const planned = modeStats.rows.find((r) => r.mode === 'planned');
  const unplanned = modeStats.rows.find((r) => r.mode === 'unplanned');
  const plannedTotal = Number(planned?.total ?? 0);
  const plannedLinked = Number(planned?.linked ?? 0);
  const plannedMissing = Number(planned?.missing ?? 0);
  const unplannedTotal = Number(unplanned?.total ?? 0);
  const unplannedMissing = Number(unplanned?.missing ?? 0);
  const unplannedWithException = Number(unplanned?.with_exc ?? 0);

  const result: PlannedReceiptLinkPlan = {
    tenantId,
    plannedTotal,
    plannedLinked,
    plannedMissing,
    unplannedTotal,
    unplannedMissing,
    unplannedWithException,
    matched: [],
    unmatched: [],
    reasonCounts: {},
  };
  const bump = (reason: UnmatchedReason) => {
    result.reasonCounts[reason] = (result.reasonCounts[reason] ?? 0) + 1;
  };

  const missingRes = await db.query<ReceiptLineRow>(
    `select l.id::text id, l.supplier_delivery_ref ref, l.receipt_id::text receipt_id,
            l.line_no, l.received_qty::text received_qty
       from goods_receipt_line l
       join goods_receipt r on r.id = l.receipt_id and r.tenant_id = l.tenant_id
      where l.tenant_id = $1 and r.receipt_mode = 'planned' and l.purchase_order_line_id is null
      order by r.receipt_no, l.line_no`,
    [tenantId],
  );
  if (missingRes.rows.length === 0) return result;

  // 老库入库明细：key = `<rkdh>#<cx>`
  const refKeys = new Set<string>();
  const legacyKeyByLine = new Map<string, string | null>();
  for (const row of missingRes.rows) {
    const key = typeof row.ref === 'string' && row.ref.startsWith(LEGACY_REF_PREFIX)
      ? row.ref.slice(LEGACY_REF_PREFIX.length)
      : null;
    legacyKeyByLine.set(row.id, key);
    if (key) refKeys.add(key);
  }
  const legacyDocs = new Map<string, Record<string, unknown>>();
  if (refKeys.size > 0) {
    const docs = await db.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id = $1 and kind = 'legacy.full.clrkdnr' and key = any($2::text[])`,
      [tenantId, [...refKeys]],
    );
    for (const d of docs.rows) legacyDocs.set(d.key, d.doc ?? {});
  }

  // 新库采购单 + 采购行 + 物料编码：identity = (order_no, line_no)
  const poRes = await db.query<{
    po_id: string;
    order_no: string;
    pol_id: string | null;
    line_no: number | null;
    quantity: string | null;
    item_code: string | null;
  }>(
    `select po.id::text po_id, po.order_no,
            pol.id::text pol_id, pol.line_no, pol.quantity::text quantity, i.code item_code
       from purchase_order po
       left join purchase_order_line pol on pol.purchase_order_id = po.id and pol.tenant_id = po.tenant_id
       left join item i on i.id = pol.item_id and i.tenant_id = pol.tenant_id
      where po.tenant_id = $1`,
    [tenantId],
  );
  const poByNo = new Map<string, string>();
  const linesByKey = new Map<string, Array<{
    polId: string; lineNo: number; quantity: string | null; itemCode: string | null;
  }>>();
  for (const r of poRes.rows) {
    poByNo.set(r.order_no, r.po_id);
    if (r.pol_id === null || r.line_no === null) continue;
    const key = `${r.order_no}#${r.line_no}`;
    const list = linesByKey.get(key) ?? [];
    list.push({ polId: r.pol_id, lineNo: r.line_no, quantity: r.quantity, itemCode: r.item_code });
    linesByKey.set(key, list);
  }

  for (const row of missingRes.rows) {
    const legacyKey = legacyKeyByLine.get(row.id) ?? null;
    if (!legacyKey) {
      result.unmatched.push({ receiptLineId: row.id, legacyRef: row.ref, reason: 'no_legacy_ref' });
      bump('no_legacy_ref');
      continue;
    }
    const doc = legacyDocs.get(legacyKey);
    if (!doc) {
      result.unmatched.push({ receiptLineId: row.id, legacyRef: row.ref, reason: 'no_legacy_doc' });
      bump('no_legacy_doc');
      continue;
    }
    const cgdhRaw = doc.cgdh;
    const cgdh = typeof cgdhRaw === 'string' ? cgdhRaw.trim() : '';
    if (!cgdh) {
      result.unmatched.push({
        receiptLineId: row.id, legacyRef: row.ref, reason: 'no_cgdh',
        detail: '老库入库明细 cgdh 为空，无采购单/采购行指向',
      });
      bump('no_cgdh');
      continue;
    }
    const m = CGDH_RE.exec(cgdh);
    if (!m) {
      result.unmatched.push({
        receiptLineId: row.id, legacyRef: row.ref, reason: 'bad_cgdh', detail: `cgdh=${cgdh}`,
      });
      bump('bad_cgdh');
      continue;
    }
    const orderNo = m[1];
    const refQty = m[2];
    const lineNo = Number(m[3]);
    if (!poByNo.has(orderNo)) {
      result.unmatched.push({
        receiptLineId: row.id, legacyRef: row.ref, reason: 'no_po', detail: `cgdh=${cgdh} 采购单 ${orderNo} 不存在`,
      });
      bump('no_po');
      continue;
    }
    const cands = linesByKey.get(`${orderNo}#${lineNo}`) ?? [];
    if (cands.length === 0) {
      result.unmatched.push({
        receiptLineId: row.id, legacyRef: row.ref, reason: 'no_line', detail: `cgdh=${cgdh} 采购行 ${lineNo} 不存在`,
      });
      bump('no_line');
      continue;
    }
    if (cands.length > 1) {
      result.unmatched.push({
        receiptLineId: row.id, legacyRef: row.ref, reason: 'ambiguous', detail: `cgdh=${cgdh} 命中 ${cands.length} 行`,
      });
      bump('ambiguous');
      continue;
    }
    const line = cands[0];
    const legacyItem = typeof doc.cldm === 'string' ? doc.cldm.trim() : '';
    const newItem = line.itemCode ?? '';
    if (!legacyItem || legacyItem !== newItem) {
      result.unmatched.push({
        receiptLineId: row.id, legacyRef: row.ref, reason: 'item_diff',
        detail: `cgdh=${cgdh} 老库物料 ${legacyItem || '空'} ≠ 新库采购行物料 ${newItem || '空'}`,
      });
      bump('item_diff');
      continue;
    }
    const legacySl = doc.sl === null || doc.sl === undefined ? '' : String(doc.sl).trim();
    if (legacySl === '' || !Number.isFinite(Number(legacySl)) || Number(legacySl) !== Number(refQty)) {
      result.unmatched.push({
        receiptLineId: row.id, legacyRef: row.ref, reason: 'qty_ref_diff',
        detail: `cgdh=${cgdh} 指向数量 ${refQty} ≠ 老库收货数量 ${legacySl || '空'}`,
      });
      bump('qty_ref_diff');
      continue;
    }
    result.matched.push({
      receiptLineId: row.id,
      legacyRef: row.ref,
      legacyKey,
      purchaseOrderId: poByNo.get(orderNo)!,
      purchaseOrderLineId: line.polId,
      orderNo,
      lineNo: line.lineNo,
      legacyItemCode: legacyItem,
      itemCode: newItem,
      legacyQty: refQty,
      newPoLineQty: line.quantity ?? '',
      qtyDiffers: line.quantity !== null && Number(line.quantity) !== Number(refQty),
    });
  }
  return result;
}

export interface ReceiptLinkBackfillOptions {
  tenantId: string;
  dryRun?: boolean;
}

export interface ReceiptLinkBackfillResult {
  tenantId: string;
  dryRun: boolean;
  carryKey: string;
  plannedTotal: number;
  plannedLinkedBefore: number;
  plannedMissingBefore: number;
  matched: number;
  unmatched: number;
  reasonCounts: Record<string, number>;
  qtyDiffersFromPoLine: number;
  updated: number;
  backedUp: number;
  plannedMissingAfter: number;
  plannedLinkedAfter: number;
  unplannedMissing: number;
  unplannedWithException: number;
  sampleMatched: Array<{
    receiptLineId: string; legacyRef: string; orderNo: string; lineNo: number;
    purchaseOrderLineId: string; legacyQty: string; newPoLineQty: string;
  }>;
  sampleUnmatched: Array<{ receiptLineId: string; legacyRef: string; reason: string; detail?: string }>;
}

/**
 * 补挂 planned 收货行 → purchase_order_line：
 * - 仅 matched（cgdh 唯一指向 + 物料一致 + 数量一致）会被写；
 * - 先备份（data_carry_backup），再带 `purchase_order_line_id is null` 条件更新；
 * - 事务内复核：实际更新数 = matched 数、补挂后缺口 = 前缺口 − 更新数，否则整体回滚。
 */
export async function backfillPlannedReceiptLinks(
  pool: Pool,
  opts: ReceiptLinkBackfillOptions,
): Promise<ReceiptLinkBackfillResult> {
  const { tenantId, dryRun = false } = opts;
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`D02:${tenantId}`]);

    const plan = await computePlannedReceiptLinkPlan(client, tenantId);
    const missingBefore = plan.plannedMissing;
    const linkedBefore = plan.plannedLinked;
    const base: ReceiptLinkBackfillResult = {
      tenantId,
      dryRun,
      carryKey: RECEIPT_LINK_CARRY_KEY,
      plannedTotal: plan.plannedTotal,
      plannedLinkedBefore: linkedBefore,
      plannedMissingBefore: missingBefore,
      matched: plan.matched.length,
      unmatched: plan.unmatched.length,
      reasonCounts: plan.reasonCounts,
      qtyDiffersFromPoLine: plan.matched.filter((m) => m.qtyDiffers).length,
      updated: 0,
      backedUp: 0,
      plannedMissingAfter: missingBefore,
      plannedLinkedAfter: linkedBefore,
      unplannedMissing: plan.unplannedMissing,
      unplannedWithException: plan.unplannedWithException,
      sampleMatched: plan.matched.slice(0, 8).map((m) => ({
        receiptLineId: m.receiptLineId,
        legacyRef: m.legacyRef,
        orderNo: m.orderNo,
        lineNo: m.lineNo,
        purchaseOrderLineId: m.purchaseOrderLineId,
        legacyQty: m.legacyQty,
        newPoLineQty: m.newPoLineQty,
      })),
      sampleUnmatched: plan.unmatched.slice(0, 8).map((u) => ({
        receiptLineId: u.receiptLineId, legacyRef: u.legacyRef, reason: u.reason, detail: u.detail,
      })),
    };

    if (dryRun || plan.matched.length === 0) {
      await client.query('commit');
      return base;
    }

    const backupRows = JSON.stringify(plan.matched.map((m) => ({
      id: m.receiptLineId,
      before_doc: { purchase_order_line_id: null, legacy_ref: m.legacyRef },
      after_doc: {
        purchase_order_line_id: m.purchaseOrderLineId,
        order_no: m.orderNo,
        line_no: m.lineNo,
        item_code: m.itemCode,
        legacy_qty: m.legacyQty,
      },
    })));
    const b = await client.query(
      `insert into data_carry_backup (tenant_id, carry_key, table_name, row_id, before_doc, after_doc)
       select $1, $2, 'goods_receipt_line', t.id::text, t.before_doc, t.after_doc
         from jsonb_to_recordset($3::jsonb) as t(id uuid, before_doc jsonb, after_doc jsonb)`,
      [tenantId, RECEIPT_LINK_CARRY_KEY, backupRows],
    );
    const backedUp = Number(b.rowCount ?? 0);

    const updateRows = JSON.stringify(plan.matched.map((m) => ({ id: m.receiptLineId, pol: m.purchaseOrderLineId })));
    const u = await client.query(
      `update goods_receipt_line l
          set purchase_order_line_id = t.pol,
              updated_at = now(),
              row_version = l.row_version + 1
         from jsonb_to_recordset($2::jsonb) as t(id uuid, pol uuid)
        where l.tenant_id = $1 and l.id = t.id
          and l.purchase_order_line_id is null
          and exists (
            select 1 from goods_receipt r
             where r.id = l.receipt_id and r.tenant_id = l.tenant_id and r.receipt_mode = 'planned'
          )`,
      [tenantId, updateRows],
    );
    const updated = Number(u.rowCount ?? 0);
    if (updated !== plan.matched.length) {
      throw new Error(`补挂行数不一致：计划 ${plan.matched.length} 行，实际更新 ${updated} 行，已回滚`);
    }
    if (backedUp !== updated) {
      throw new Error(`备份行数不一致：备份 ${backedUp} 行，更新 ${updated} 行，已回滚`);
    }

    const after = await computePlannedReceiptLinkPlan(client, tenantId);
    if (after.plannedMissing !== missingBefore - updated) {
      throw new Error(
        `补挂后缺口不一致：补挂前 ${missingBefore}，更新 ${updated}，补挂后 ${after.plannedMissing}，已回滚`,
      );
    }
    if (after.plannedLinked !== linkedBefore + updated) {
      throw new Error(
        `补挂后已挂数不一致：补挂前 ${linkedBefore}，更新 ${updated}，补挂后 ${after.plannedLinked}，已回滚`,
      );
    }

    await client.query('commit');
    return {
      ...base,
      updated,
      backedUp,
      plannedMissingAfter: after.plannedMissing,
      plannedLinkedAfter: after.plannedLinked,
      unplannedMissing: after.unplannedMissing,
      unplannedWithException: after.unplannedWithException,
      sampleUnmatched: after.unmatched.slice(0, 8).map((u2) => ({
        receiptLineId: u2.receiptLineId, legacyRef: u2.legacyRef, reason: u2.reason, detail: u2.detail,
      })),
    };
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export interface AnchorAudit {
  tenantId: string;
  productionAnchor: {
    orderNo: string;
    found: boolean;
    orderId: string | null;
    status: string | null;
    plannedQty: string | null;
    workOperations: number;
    reports: number;
    numericShellReports: number;
    reportsWithLabor: number;
    reportsZeroLaborOther: number;
    laborEntries: number;
    employees: number;
    minStartsAt: string | null;
    maxStartsAt: string | null;
    totalMinutes: string;
    totalHours: number;
    zeroMinuteRows: number;
    nullMinuteRows: number;
    disposition: string;
  };
  emptyOrder: {
    orderNo: string;
    found: boolean;
    status: string | null;
    plannedQty: string | null;
    workOperations: number;
    reports: number;
    disposition: string;
  };
  salesAnchor: {
    orderNo: string;
    found: boolean;
    status: string | null;
    lines: number;
    zeroOrderedQtyLines: number;
    deliveryLines: number;
    deliveries: number;
    deliveryQty: string;
    disposition: string;
  };
  legacyAnchors: {
    total: number;
    resolvable: Array<{ subjectId: string; objectId: string | null; target: string }>;
    dangling: Array<{ subjectId: string; objectId: string | null }>;
    events: number;
    disposition: string;
  };
  zeroHourRows: {
    legacyProduceWorkers: number;
    laborEntryData: number;
    diff: number;
    zeroMinuteInData: number;
    disposition: string;
  };
}

async function tableExists(db: Q, name: string): Promise<boolean> {
  const r = await db.query<{ t: string | null }>(`select to_regclass($1)::text t`, [`public.${name}`]);
  return Boolean(r.rows[0]?.t);
}

/**
 * 只读登记：锚点工单 / 空壳工单 / 锚点销售订单 / 悬空 legacy_anchor / 零工时口径。
 * 不写任何表；业务确认旧源前原样保留。
 */
export async function auditAnchorAttribution(db: Q, tenantId: string): Promise<AnchorAudit> {
  // 1) 锚点工单
  const poRes = await db.query<{ id: string; order_no: string; status: string; planned_qty: string }>(
    `select id::text id, order_no, status, planned_qty::text planned_qty
       from production_order
      where tenant_id = $1 and order_no in ('LEGACY_DEFAULT_production_order', '2025041138R4')`,
    [tenantId],
  );
  const anchorOrder = poRes.rows.find((r) => r.order_no === 'LEGACY_DEFAULT_production_order');
  const emptyOrderRow = poRes.rows.find((r) => r.order_no === '2025041138R4');

  let workOperations = 0;
  let reports = 0;
  let numericShellReports = 0;
  let reportsWithLabor = 0;
  let reportsZeroLaborOther = 0;
  let laborEntries = 0;
  let employees = 0;
  let minStartsAt: string | null = null;
  let maxStartsAt: string | null = null;
  let totalMinutes = '0';
  let zeroMinuteRows = 0;
  let nullMinuteRows = 0;

  if (anchorOrder) {
    const wo = await db.query<{ c: string }>(
      `select count(*)::text c from work_operation where tenant_id = $1 and production_order_id = $2`,
      [tenantId, anchorOrder.id],
    );
    workOperations = Number(wo.rows[0]?.c ?? 0);

    const rep = await db.query<{ report_no: string; origin_system: string | null; labor_count: string }>(
      `select r.report_no, r.origin_system,
              (select count(*) from labor_entry e where e.tenant_id = r.tenant_id and e.report_id = r.id)::text labor_count
         from production_report r
         join work_operation w on w.id = r.work_operation_id and w.tenant_id = r.tenant_id
        where r.tenant_id = $1 and w.production_order_id = $2`,
      [tenantId, anchorOrder.id],
    );
    reports = rep.rows.length;
    for (const r of rep.rows) {
      const lc = Number(r.labor_count);
      if (lc > 0) { reportsWithLabor += 1; continue; }
      if (/^\d+$/.test(String(r.report_no ?? ''))) numericShellReports += 1;
      else reportsZeroLaborOther += 1;
    }

    const hasData = (await tableExists(db, 'labor_entry_data'));
    const laborSql = hasData
      ? `select count(*)::text labs,
                count(distinct e.employee_id)::text emps,
                min(e.starts_at)::text min_at,
                max(e.starts_at)::text max_at,
                coalesce(sum(d.actual_minutes), 0)::text total_min,
                count(*) filter (where d.actual_minutes = 0)::text zero_min,
                count(*) filter (where d.actual_minutes is null)::text null_min
           from labor_entry e
           left join labor_entry_data d on d.id = e.id and d.tenant_id = e.tenant_id
           join production_report r on r.id = e.report_id and r.tenant_id = e.tenant_id
           join work_operation w on w.id = r.work_operation_id and w.tenant_id = r.tenant_id
          where e.tenant_id = $1 and w.production_order_id = $2`
      : `select count(*)::text labs,
                count(distinct e.employee_id)::text emps,
                min(e.starts_at)::text min_at,
                max(e.starts_at)::text max_at,
                '0' total_min, '0' zero_min, '0' null_min
           from labor_entry e
           join production_report r on r.id = e.report_id and r.tenant_id = e.tenant_id
           join work_operation w on w.id = r.work_operation_id and w.tenant_id = r.tenant_id
          where e.tenant_id = $1 and w.production_order_id = $2`;
    const lab = await db.query<{
      labs: string; emps: string; min_at: string | null; max_at: string | null;
      total_min: string; zero_min: string; null_min: string;
    }>(laborSql, [tenantId, anchorOrder.id]);
    const lrow = lab.rows[0];
    laborEntries = Number(lrow?.labs ?? 0);
    employees = Number(lrow?.emps ?? 0);
    minStartsAt = lrow?.min_at ?? null;
    maxStartsAt = lrow?.max_at ?? null;
    totalMinutes = lrow?.total_min ?? '0';
    zeroMinuteRows = Number(lrow?.zero_min ?? 0);
    nullMinuteRows = Number(lrow?.null_min ?? 0);
  }

  // 2) 空壳工单 2025041138R4
  let emptyWos = 0;
  let emptyReps = 0;
  if (emptyOrderRow) {
    const ew = await db.query<{ wos: string; reps: string }>(
      `select (select count(*) from work_operation w where w.tenant_id = $1 and w.production_order_id = $2)::text wos,
              (select count(*) from production_report r
                 join work_operation w on w.id = r.work_operation_id and w.tenant_id = r.tenant_id
                where r.tenant_id = $1 and w.production_order_id = $2)::text reps`,
      [tenantId, emptyOrderRow.id],
    );
    emptyWos = Number(ew.rows[0]?.wos ?? 0);
    emptyReps = Number(ew.rows[0]?.reps ?? 0);
  }

  // 3) 锚点销售订单
  const soRes = await db.query<{ id: string; order_no: string; status: string }>(
    `select id::text id, order_no, status from sales_order
      where tenant_id = $1 and order_no = 'LEGACY_DEFAULT_sales_order'`,
    [tenantId],
  );
  const anchorSo = soRes.rows[0];
  let soLines = 0;
  let soZeroQty = 0;
  let soDeliveryLines = 0;
  let soDeliveries = 0;
  let soDeliveryQty = '0';
  if (anchorSo) {
    const lines = await db.query<{ lines: string; zero_qty: string }>(
      `select count(*)::text lines,
              count(*) filter (where ordered_qty = 0)::text zero_qty
         from sales_order_line where tenant_id = $1 and order_id = $2`,
      [tenantId, anchorSo.id],
    );
    soLines = Number(lines.rows[0]?.lines ?? 0);
    soZeroQty = Number(lines.rows[0]?.zero_qty ?? 0);
    const dl = await db.query<{ dls: string; dds: string; qty: string }>(
      `select count(*)::text dls,
              count(distinct dl.delivery_id)::text dds,
              coalesce(sum(dl.quantity), 0)::text qty
         from delivery_line dl
         join sales_order_line sl on sl.id = dl.sales_order_line_id and sl.tenant_id = dl.tenant_id
        where dl.tenant_id = $1 and sl.order_id = $2`,
      [tenantId, anchorSo.id],
    );
    soDeliveryLines = Number(dl.rows[0]?.dls ?? 0);
    soDeliveries = Number(dl.rows[0]?.dds ?? 0);
    soDeliveryQty = dl.rows[0]?.qty ?? '0';
  }

  // 4) legacy_anchor 主体可解析性
  const subj = await db.query<{ id: string; object_id: string | null }>(
    `select id::text id, object_id::text object_id from business_subject
      where tenant_id = $1 and subject_kind = 'legacy_anchor' order by id`,
    [tenantId],
  );
  const resolvable: AnchorAudit['legacyAnchors']['resolvable'] = [];
  const dangling: AnchorAudit['legacyAnchors']['dangling'] = [];
  const hasUserAccount = await tableExists(db, 'user_account');
  let hitUserAccounts = new Set<string>();
  if (hasUserAccount && subj.rows.length > 0) {
    const ids = subj.rows.map((s) => s.object_id).filter((x): x is string => Boolean(x));
    if (ids.length > 0) {
      const ua = await db.query<{ id: string }>(
        `select id::text id from user_account where id = any($1::uuid[])`,
        [ids],
      );
      hitUserAccounts = new Set(ua.rows.map((r) => r.id));
    }
  }
  for (const s of subj.rows) {
    if (s.object_id && hitUserAccounts.has(s.object_id)) {
      resolvable.push({ subjectId: s.id, objectId: s.object_id, target: 'user_account' });
    } else {
      dangling.push({ subjectId: s.id, objectId: s.object_id });
    }
  }
  let anchorEvents = 0;
  if (subj.rows.length > 0 && (await tableExists(db, 'business_state_event'))) {
    const ev = await db.query<{ c: string }>(
      `select count(*)::text c from business_state_event where subject_id = any($1::uuid[])`,
      [subj.rows.map((s) => s.id)],
    );
    anchorEvents = Number(ev.rows[0]?.c ?? 0);
  }

  // 5) 零工时口径：老库 produceWorkers vs 新 labor_entry_data
  const zw = await db.query<{ legacy: string; data: string; zero_min: string }>(
    `select (select count(*) from records_data where tenant_id = $1 and kind = 'legacy.full.produceWorkers')::text legacy,
            ${(await tableExists(db, 'labor_entry_data'))
              ? `(select count(*) from labor_entry_data where tenant_id = $1)`
              : `0`}::text data,
            ${(await tableExists(db, 'labor_entry_data'))
              ? `(select count(*) from labor_entry_data where tenant_id = $1 and actual_minutes = 0)`
              : `0`}::text zero_min`,
    [tenantId],
  );
  const legacyWorkers = Number(zw.rows[0]?.legacy ?? 0);
  const newLaborData = Number(zw.rows[0]?.data ?? 0);

  return {
    tenantId,
    productionAnchor: {
      orderNo: 'LEGACY_DEFAULT_production_order',
      found: Boolean(anchorOrder),
      orderId: anchorOrder?.id ?? null,
      status: anchorOrder?.status ?? null,
      plannedQty: anchorOrder?.planned_qty ?? null,
      workOperations,
      reports,
      numericShellReports,
      reportsWithLabor,
      reportsZeroLaborOther,
      laborEntries,
      employees,
      minStartsAt,
      maxStartsAt,
      totalMinutes,
      totalHours: Number((Number(totalMinutes) / 60).toFixed(4)),
      zeroMinuteRows,
      nullMinuteRows,
      disposition: ANCHOR_DISPOSITION,
    },
    emptyOrder: {
      orderNo: '2025041138R4',
      found: Boolean(emptyOrderRow),
      status: emptyOrderRow?.status ?? null,
      plannedQty: emptyOrderRow?.planned_qty ?? null,
      workOperations: emptyWos,
      reports: emptyReps,
      disposition: ANCHOR_DISPOSITION,
    },
    salesAnchor: {
      orderNo: 'LEGACY_DEFAULT_sales_order',
      found: Boolean(anchorSo),
      status: anchorSo?.status ?? null,
      lines: soLines,
      zeroOrderedQtyLines: soZeroQty,
      deliveryLines: soDeliveryLines,
      deliveries: soDeliveries,
      deliveryQty: soDeliveryQty,
      disposition: ANCHOR_DISPOSITION,
    },
    legacyAnchors: {
      total: subj.rows.length,
      resolvable,
      dangling,
      events: anchorEvents,
      disposition: ANCHOR_DISPOSITION,
    },
    zeroHourRows: {
      legacyProduceWorkers: legacyWorkers,
      laborEntryData: newLaborData,
      diff: legacyWorkers - newLaborData,
      zeroMinuteInData: Number(zw.rows[0]?.zero_min ?? 0),
      disposition: '零工时工人行不入 labor_entry_data（不补 0 工时行），口径登记待业务确认',
    },
  };
}
