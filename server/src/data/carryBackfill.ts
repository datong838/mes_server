/**
 * data/carryBackfill.ts —— D04 承接键历史补挂（P-01 / P-02 / D-83 uom）
 *
 * 按用户 2026-12-17 批准的 D03 五源复核建议方案（evidence/D03-承接键补挂.md §8.4）：
 *   P-01 订单行→工单：老库 khddnr(wfddbh=工单号, cx=行号) 经 sales_order.order_no + sales_order_line.line_no
 *        1:1 还原订单行；命中现库 production_order（order_no=wfddbh）8,196 张 / 14,866 条逐行链接：
 *        · 单订单行工单 5,400 张 → 写 production_order.sales_order_line_id（主承接键）；
 *        · 多订单行工单 2,796 张 → 主列保持 null（不伪造单一来源），逐行入 production_order_sales_line_map；
 *        · 全部 14,866 条链接入映射表（basis=legacy_khddnr_wfddbh，legacy_ref=khddnr:<wfddbh>#<cx>）。
 *   P-02 采购行→领料申请行：老库 cljhcgdnr(sqdh,sqdcx) 命中 materialNeedDetails(sqdh,cx) 经
 *        material_requisition.requisition_no + material_requisition_line.line_no 唯一还原 8,313 条；
 *        写 purchase_order_line.material_requisition_line_id（物料一致校验，0 例外）；896 行 sqdh 空为直采无源。
 *   D-83 领料行 uom：material_requisition_line.uom_id 空 → 按 item.primary_uom_id（join uom 校验）补 9,404 行；
 *        4 行 item_id 空（旧物料主数据缺码）保持空，只读登记。
 *
 * 纪律：先备份再改（data_carry_backup：before/after 原值 + legacy_ref）、单事务 + advisory lock、
 * 更新带 is null 条件、计数守恒不满足即回滚、重跑幂等。
 */

import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Db = Pool | PoolClient;

export const D04_CARRY_KEYS = {
  p01: 'D04-p01-order-line-key-v1',
  p02: 'D04-p02-requisition-line-key-v1',
  d83Uom: 'D04-d83-requisition-uom-v1',
} as const;

export const D04_P01_BASIS = 'legacy_khddnr_wfddbh';

export interface P01Link {
  productionOrderId: string;
  salesOrderLineId: string;
  legacyRef: string;
  legacyRows: number;
  sourceQuantity: string | null;
}

export interface P01Plan {
  legacyRows: number;
  mappedLegacyRows: number;
  links: P01Link[];
  single: P01Link[];
  multi: P01Link[];
  singleOrderIds: string[];
  multiOrderIds: string[];
}

export interface P02Link {
  purchaseOrderLineId: string;
  materialRequisitionLineId: string;
  legacyRef: string;
  itemMatch: boolean;
}

export interface P02Plan {
  legacyRows: number;
  sqdhPresent: number;
  directNoSqdh: number;
  links: P02Link[];
  mismatch: P02Link[];
  duplicatePurchaseLineIds: string[];
}

export interface D83UomFix {
  lineId: string;
  itemId: string;
  uomAfter: string;
}

export interface D83UomPlan {
  totalLines: number;
  uomNull: number;
  itemNull: number;
  fixable: D83UomFix[];
  noPrimaryUom: number;
}

export interface CarryAudit {
  p01: {
    legacyRows: number;
    mappedLegacyRows: number;
    productionOrdersMatched: number;
    singleOrders: number;
    multiOrders: number;
    links: number;
    keyed: number;
    mapRows: number;
  };
  p02: {
    legacyRows: number;
    sqdhPresent: number;
    mrlMatched: number;
    keyed: number;
    directNoSqdh: number;
  };
  d83Uom: {
    totalLines: number;
    uomNull: number;
    uomFilled: number;
    itemNull: number;
    fixable: number;
  };
  backups: Record<string, number>;
}

// ── 只读计划 ────────────────────────────────────────────────────────────────

function toP01Link(r: { po_id: string; sol_id: string; legacy_ref: string; legacy_rows: number; source_qty: string | null }): P01Link {
  return {
    productionOrderId: r.po_id,
    salesOrderLineId: r.sol_id,
    legacyRef: r.legacy_ref,
    legacyRows: Number(r.legacy_rows),
    sourceQuantity: r.source_qty,
  };
}

/** P-01 逐行来源计划：老库 khddnr → 新 sales_order_line → 现库 production_order（只读）。 */
export async function computeP01Plan(db: Db, tenantId: string): Promise<P01Plan> {
  const legacy = await db.query<{ total: string }>(
    `select count(*)::text total from records_data where tenant_id = $1 and kind = 'legacy.full.khddnr'`,
    [tenantId],
  );
  const mapped = await db.query<{ total: string }>(
    `select count(*)::text total
       from records_data r
       join sales_order so on so.tenant_id = $1 and so.order_no = r.doc->>'wfddbh'
       join sales_order_line sol on sol.tenant_id = $1 and sol.order_id = so.id and sol.line_no = (r.doc->>'cx')::int
      where r.tenant_id = $1 and r.kind = 'legacy.full.khddnr'`,
    [tenantId],
  );
  const r = await db.query<{ po_id: string; sol_id: string; legacy_ref: string; legacy_rows: number; source_qty: string | null }>(
    `with joined as (
       select p.id po_id, sol.id sol_id, r.key legacy_key, nullif(r.doc->>'dhsl', '')::numeric dhsl
         from records_data r
         join sales_order so on so.tenant_id = $1 and so.order_no = r.doc->>'wfddbh'
         join sales_order_line sol on sol.tenant_id = $1 and sol.order_id = so.id and sol.line_no = (r.doc->>'cx')::int
         join production_order p on p.tenant_id = $1 and p.order_no = r.doc->>'wfddbh'
        where r.tenant_id = $1 and r.kind = 'legacy.full.khddnr'
     )
     select po_id::text po_id, sol_id::text sol_id, min(legacy_key) legacy_ref,
            count(*)::int legacy_rows, sum(dhsl)::text source_qty
       from joined group by po_id, sol_id order by po_id, sol_id`,
    [tenantId],
  );
  const links = r.rows.map(toP01Link);
  const byPo = new Map<string, P01Link[]>();
  for (const l of links) {
    const arr = byPo.get(l.productionOrderId);
    if (arr) arr.push(l); else byPo.set(l.productionOrderId, [l]);
  }
  const single: P01Link[] = [];
  const multi: P01Link[] = [];
  const singleOrderIds: string[] = [];
  const multiOrderIds: string[] = [];
  for (const [poId, ls] of [...byPo.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (ls.length === 1) {
      single.push(ls[0]);
      singleOrderIds.push(poId);
    } else {
      multi.push(...ls);
      multiOrderIds.push(poId);
    }
  }
  return {
    legacyRows: Number(legacy.rows[0]?.total ?? 0),
    mappedLegacyRows: Number(mapped.rows[0]?.total ?? 0),
    links, single, multi, singleOrderIds, multiOrderIds,
  };
}

/** P-02 逐行来源计划：老库 cljhcgdnr → purchase_order_line 与 material_requisition_line（只读）。 */
export async function computeP02Plan(db: Db, tenantId: string): Promise<P02Plan> {
  const legacy = await db.query<{ total: string; sqdh: string }>(
    `select count(*)::text total,
            count(*) filter (where coalesce(doc->>'sqdh', '') <> '')::text sqdh
       from records_data where tenant_id = $1 and kind = 'legacy.full.cljhcgdnr'`,
    [tenantId],
  );
  const r = await db.query<{ pol_id: string; mrl_id: string; legacy_ref: string; item_match: boolean }>(
    `with joined as (
       select pol.id pol_id, mrl.id mrl_id, r.key legacy_key, (pol.item_id = mrl.item_id) item_match
         from records_data r
         join purchase_order po on po.tenant_id = $1 and po.order_no = r.doc->>'cgdh'
         join purchase_order_line pol on pol.tenant_id = $1 and pol.purchase_order_id = po.id
              and pol.line_no = (r.doc->>'cx')::int
         join material_requisition mr on mr.tenant_id = $1 and mr.requisition_no = r.doc->>'sqdh'
         join material_requisition_line mrl on mrl.tenant_id = $1 and mrl.requisition_id = mr.id
              and mrl.line_no = (r.doc->>'sqdcx')::int
        where r.tenant_id = $1 and r.kind = 'legacy.full.cljhcgdnr'
          and coalesce(r.doc->>'sqdh', '') <> ''
     )
     select pol_id::text pol_id, mrl_id::text mrl_id, min(legacy_key) legacy_ref, bool_and(item_match) item_match
       from joined group by pol_id, mrl_id order by pol_id`,
    [tenantId],
  );
  const all: P02Link[] = r.rows.map((x) => ({
    purchaseOrderLineId: x.pol_id,
    materialRequisitionLineId: x.mrl_id,
    legacyRef: x.legacy_ref,
    itemMatch: x.item_match,
  }));
  const links = all.filter((x) => x.itemMatch);
  const mismatch = all.filter((x) => !x.itemMatch);
  const countByPol = new Map<string, number>();
  for (const l of links) countByPol.set(l.purchaseOrderLineId, (countByPol.get(l.purchaseOrderLineId) ?? 0) + 1);
  const duplicatePurchaseLineIds = [...countByPol.entries()].filter(([, n]) => n > 1).map(([id]) => id).sort();
  const total = Number(legacy.rows[0]?.total ?? 0);
  const sqdhPresent = Number(legacy.rows[0]?.sqdh ?? 0);
  return { legacyRows: total, sqdhPresent, directNoSqdh: total - sqdhPresent, links, mismatch, duplicatePurchaseLineIds };
}

/** D-83 uom 补迁计划：uom_id 空且 item.primary_uom_id 有效（join uom 命中）。 */
export async function computeD83UomPlan(db: Db, tenantId: string): Promise<D83UomPlan> {
  const agg = await db.query<{ total: string; uom_null: string; item_null: string; uom_filled: string }>(
    `select count(*)::text total,
            count(*) filter (where uom_id is null)::text uom_null,
            count(*) filter (where item_id is null)::text item_null,
            count(*) filter (where uom_id is not null)::text uom_filled
       from material_requisition_line where tenant_id = $1`,
    [tenantId],
  );
  const fix = await db.query<{ line_id: string; item_id: string; uom_after: string }>(
    `select l.id::text line_id, l.item_id::text item_id, i.primary_uom_id::text uom_after
       from material_requisition_line l
       join item i on i.tenant_id = l.tenant_id and i.id = l.item_id
       join uom u on u.tenant_id = i.tenant_id and u.id = i.primary_uom_id
      where l.tenant_id = $1 and l.uom_id is null
      order by l.id`,
    [tenantId],
  );
  const fixable = fix.rows.map((x) => ({ lineId: x.line_id, itemId: x.item_id, uomAfter: x.uom_after }));
  const a = agg.rows[0];
  const uomNull = Number(a?.uom_null ?? 0);
  const itemNull = Number(a?.item_null ?? 0);
  return {
    totalLines: Number(a?.total ?? 0),
    uomNull,
    itemNull,
    fixable,
    noPrimaryUom: uomNull - fixable.length,
  };
}

// ── 回填执行（备份 + 单事务 + 幂等） ────────────────────────────────────────

export interface BackfillResult {
  carryKey: string;
  dryRun: boolean;
  matched: number;
  updated: number;
  alreadyDone: number;
  backupInserted: number;
  extra?: Record<string, number | string | null>;
}

async function withTx<T>(db: Db, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  if (typeof (db as Pool).connect !== 'function') {
    // 已在事务内：直接执行（测试/调用方自带事务）
    return fn(db as PoolClient);
  }
  const client = await (db as Pool).connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

async function lockKey(c: PoolClient, key: string): Promise<void> {
  await c.query(`select pg_advisory_xact_lock(hashtext($1))`, [key]);
}

/** P-01 补挂：映射表全量 14,866 链接 + 单订单行工单 5,400 张写主列。 */
export async function backfillP01(db: Db, opts: { tenantId: string; dryRun?: boolean }): Promise<BackfillResult> {
  const { tenantId } = opts;
  const dryRun = !!opts.dryRun;
  const plan = await computeP01Plan(db, tenantId);
  const existing = await db.query<{ po_id: string; sol_id: string }>(
    `select id::text po_id, sales_order_line_id::text sol_id from production_order
      where tenant_id = $1 and sales_order_line_id is not null`,
    [tenantId],
  );
  const singleByPo = new Map(plan.single.map((l) => [l.productionOrderId, l]));
  const existingByPo = new Map(existing.rows.map((r) => [r.po_id, r.sol_id]));
  let alreadyDone = 0;
  const toUpdate: P01Link[] = [];
  for (const [poId, solId] of existingByPo) {
    const want = singleByPo.get(poId);
    if (!want) {
      throw new Error(`P-01 冲突：非单订单行工单（或旧源无记录）${poId} 已写主键 ${solId}，拒绝覆盖`);
    }
    if (want.salesOrderLineId !== solId) {
      throw new Error(`P-01 冲突：工单 ${poId} 已写订单行 ${solId}，与旧源 ${want.salesOrderLineId} 不一致，拒绝覆盖`);
    }
    alreadyDone++;
  }
  for (const l of plan.single) if (!existingByPo.has(l.productionOrderId)) toUpdate.push(l);

  const out: BackfillResult = {
    carryKey: D04_CARRY_KEYS.p01,
    dryRun,
    matched: plan.single.length,
    updated: 0,
    alreadyDone,
    backupInserted: 0,
    extra: {
      legacyRows: plan.legacyRows,
      mappedLegacyRows: plan.mappedLegacyRows,
      links: plan.links.length,
      multiLinks: plan.multi.length,
      multiOrders: plan.multiOrderIds.length,
      singleOrders: plan.singleOrderIds.length,
    },
  };
  if (dryRun) {
    out.updated = toUpdate.length;
    return out;
  }

  return withTx(db, async (c) => {
    await lockKey(c, D04_CARRY_KEYS.p01);
    // ① 逐行映射表（全量链接；幂等 on conflict do nothing）
    const CHUNK = 500;
    let mapInserted = 0;
    for (let i = 0; i < plan.links.length; i += CHUNK) {
      const chunk = plan.links.slice(i, i + CHUNK);
      const r = await c.query(
        `insert into production_order_sales_line_map
           (id, tenant_id, production_order_id, sales_order_line_id, basis, legacy_ref, source_quantity)
         select v.id, $1, v.po_id, v.sol_id, $2, v.legacy_ref, v.qty
           from unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::text[], $7::numeric[]) as v(id, po_id, sol_id, legacy_ref, qty)
         on conflict (tenant_id, production_order_id, sales_order_line_id) do nothing`,
        [
          tenantId, D04_P01_BASIS,
          chunk.map(() => randomUUID()), chunk.map((l) => l.productionOrderId), chunk.map((l) => l.salesOrderLineId),
          chunk.map((l) => l.legacyRef), chunk.map((l) => l.sourceQuantity),
        ],
      );
      mapInserted += r.rowCount ?? 0;
    }
    // ② 单订单行工单主列：先备份原值，再带 is null 条件更新
    let backupInserted = 0;
    if (toUpdate.length > 0) {
      const ids = toUpdate.map((l) => l.productionOrderId);
      const sols = toUpdate.map((l) => l.salesOrderLineId);
      const refs = toUpdate.map((l) => l.legacyRef);
      const b = await c.query(
        `insert into data_carry_backup (tenant_id, carry_key, table_name, row_id, before_doc, after_doc)
         select p.tenant_id, $1::text, 'production_order', p.id::text,
                jsonb_build_object('sales_order_line_id', p.sales_order_line_id, 'row_version', p.row_version),
                jsonb_build_object('sales_order_line_id', v.sol_id, 'row_version', p.row_version + 1,
                                    'basis', $2::text, 'legacy_ref', v.legacy_ref)
           from unnest($3::uuid[], $4::uuid[], $5::text[]) as v(po_id, sol_id, legacy_ref)
           join production_order p on p.tenant_id = $6::uuid and p.id = v.po_id and p.sales_order_line_id is null`,
        [D04_CARRY_KEYS.p01, D04_P01_BASIS, ids, sols, refs, tenantId],
      );
      backupInserted = b.rowCount ?? 0;
      if (backupInserted !== toUpdate.length) {
        throw new Error(`P-01 备份计数不符：应备份 ${toUpdate.length}，实备 ${backupInserted}，回滚`);
      }
      const u = await c.query(
        `update production_order p
            set sales_order_line_id = v.sol_id, row_version = p.row_version + 1, updated_at = now()
           from unnest($1::uuid[], $2::uuid[]) as v(po_id, sol_id)
          where p.tenant_id = $3 and p.id = v.po_id and p.sales_order_line_id is null`,
        [ids, sols, tenantId],
      );
      if ((u.rowCount ?? 0) !== toUpdate.length) {
        throw new Error(`P-01 更新计数不符：应更新 ${toUpdate.length}，实更 ${u.rowCount ?? 0}，回滚`);
      }
    }
    const after = await c.query<{ keyed: string }>(
      `select count(*)::text keyed from production_order where tenant_id = $1 and sales_order_line_id is not null`,
      [tenantId],
    );
    const keyedAfter = Number(after.rows[0]?.keyed ?? 0);
    if (keyedAfter !== plan.single.length) {
      throw new Error(`P-01 复核不符：补挂后主键 ${keyedAfter} ≠ 单订单行工单 ${plan.single.length}，回滚`);
    }
    return {
      ...out,
      updated: toUpdate.length,
      backupInserted,
      extra: { ...out.extra, mapInserted, keyedAfter },
    };
  });
}

/** P-02 补挂：8,313 条采购行写 material_requisition_line_id。 */
export async function backfillP02(db: Db, opts: { tenantId: string; dryRun?: boolean }): Promise<BackfillResult> {
  const { tenantId } = opts;
  const dryRun = !!opts.dryRun;
  const plan = await computeP02Plan(db, tenantId);
  if (plan.mismatch.length > 0) {
    throw new Error(`P-02 有 ${plan.mismatch.length} 条链接物料不一致（采购行物料 ≠ 领料申请行物料），拒绝补挂`);
  }
  if (plan.duplicatePurchaseLineIds.length > 0) {
    throw new Error(`P-02 有 ${plan.duplicatePurchaseLineIds.length} 条采购行指向多个领料申请行，拒绝补挂`);
  }
  const existing = await db.query<{ pol_id: string; mrl_id: string }>(
    `select id::text pol_id, material_requisition_line_id::text mrl_id
       from purchase_order_line
      where tenant_id = $1 and material_requisition_line_id is not null`,
    [tenantId],
  );
  const wantByPol = new Map(plan.links.map((l) => [l.purchaseOrderLineId, l]));
  let alreadyDone = 0;
  const toUpdate: P02Link[] = [];
  for (const row of existing.rows) {
    const want = wantByPol.get(row.pol_id);
    if (!want) throw new Error(`P-02 冲突：采购行 ${row.pol_id} 已有关联领料行 ${row.mrl_id}，但旧源无对应链接，拒绝覆盖`);
    if (want.materialRequisitionLineId !== row.mrl_id) {
      throw new Error(`P-02 冲突：采购行 ${row.pol_id} 已写领料行 ${row.mrl_id}，与旧源 ${want.materialRequisitionLineId} 不一致，拒绝覆盖`);
    }
    alreadyDone++;
  }
  const doneSet = new Set(existing.rows.map((r) => r.pol_id));
  for (const l of plan.links) if (!doneSet.has(l.purchaseOrderLineId)) toUpdate.push(l);

  const out: BackfillResult = {
    carryKey: D04_CARRY_KEYS.p02,
    dryRun,
    matched: plan.links.length,
    updated: 0,
    alreadyDone,
    backupInserted: 0,
    extra: {
      legacyRows: plan.legacyRows,
      sqdhPresent: plan.sqdhPresent,
      directNoSqdh: plan.directNoSqdh,
      mismatch: plan.mismatch.length,
    },
  };
  if (dryRun) {
    out.updated = toUpdate.length;
    return out;
  }

  return withTx(db, async (c) => {
    await lockKey(c, D04_CARRY_KEYS.p02);
    let backupInserted = 0;
    if (toUpdate.length > 0) {
      const ids = toUpdate.map((l) => l.purchaseOrderLineId);
      const mrls = toUpdate.map((l) => l.materialRequisitionLineId);
      const refs = toUpdate.map((l) => l.legacyRef);
      const b = await c.query(
        `insert into data_carry_backup (tenant_id, carry_key, table_name, row_id, before_doc, after_doc)
         select p.tenant_id, $1::text, 'purchase_order_line', p.id::text,
                jsonb_build_object('material_requisition_line_id', p.material_requisition_line_id, 'row_version', p.row_version),
                jsonb_build_object('material_requisition_line_id', v.mrl_id, 'row_version', p.row_version + 1,
                                    'basis', 'legacy_cljhcgdnr_sqdh', 'legacy_ref', v.legacy_ref)
           from unnest($2::uuid[], $3::uuid[], $4::text[]) as v(pol_id, mrl_id, legacy_ref)
           join purchase_order_line p on p.tenant_id = $5::uuid and p.id = v.pol_id and p.material_requisition_line_id is null`,
        [D04_CARRY_KEYS.p02, ids, mrls, refs, tenantId],
      );
      backupInserted = b.rowCount ?? 0;
      if (backupInserted !== toUpdate.length) {
        throw new Error(`P-02 备份计数不符：应备份 ${toUpdate.length}，实备 ${backupInserted}，回滚`);
      }
      const u = await c.query(
        `update purchase_order_line p
            set material_requisition_line_id = v.mrl_id, row_version = p.row_version + 1, updated_at = now()
           from unnest($1::uuid[], $2::uuid[]) as v(pol_id, mrl_id)
          where p.tenant_id = $3 and p.id = v.pol_id and p.material_requisition_line_id is null`,
        [ids, mrls, tenantId],
      );
      if ((u.rowCount ?? 0) !== toUpdate.length) {
        throw new Error(`P-02 更新计数不符：应更新 ${toUpdate.length}，实更 ${u.rowCount ?? 0}，回滚`);
      }
    }
    const after = await c.query<{ keyed: string }>(
      `select count(*)::text keyed from purchase_order_line
        where tenant_id = $1 and material_requisition_line_id is not null`,
      [tenantId],
    );
    const keyedAfter = Number(after.rows[0]?.keyed ?? 0);
    if (keyedAfter !== plan.links.length) {
      throw new Error(`P-02 复核不符：补挂后带键 ${keyedAfter} ≠ 有源链接 ${plan.links.length}，回滚`);
    }
    return { ...out, updated: toUpdate.length, backupInserted, extra: { ...out.extra, keyedAfter } };
  });
}

/** D-83 uom 补迁：material_requisition_line.uom_id ← item.primary_uom_id（9,404 行）。 */
export async function backfillD83Uom(db: Db, opts: { tenantId: string; dryRun?: boolean }): Promise<BackfillResult> {
  const { tenantId } = opts;
  const dryRun = !!opts.dryRun;
  const plan = await computeD83UomPlan(db, tenantId);
  const existingFilled = plan.totalLines - plan.uomNull;
  const out: BackfillResult = {
    carryKey: D04_CARRY_KEYS.d83Uom,
    dryRun,
    matched: plan.fixable.length,
    updated: 0,
    alreadyDone: existingFilled,
    backupInserted: 0,
    extra: {
      totalLines: plan.totalLines,
      uomNullBefore: plan.uomNull,
      itemNull: plan.itemNull,
      noPrimaryUom: plan.noPrimaryUom,
    },
  };
  if (dryRun) {
    out.updated = plan.fixable.length;
    return out;
  }
  if (plan.fixable.length === 0) return out;

  return withTx(db, async (c) => {
    await lockKey(c, D04_CARRY_KEYS.d83Uom);
    const ids = plan.fixable.map((f) => f.lineId);
    const uoms = plan.fixable.map((f) => f.uomAfter);
    const b = await c.query(
      `insert into data_carry_backup (tenant_id, carry_key, table_name, row_id, before_doc, after_doc)
       select l.tenant_id, $1::text, 'material_requisition_line', l.id::text,
              jsonb_build_object('uom_id', l.uom_id, 'row_version', l.row_version),
              jsonb_build_object('uom_id', v.uom_id, 'row_version', l.row_version + 1,
                                  'basis', 'item_primary_uom', 'item_id', l.item_id::text)
         from unnest($2::uuid[], $3::uuid[]) as v(line_id, uom_id)
         join material_requisition_line l on l.tenant_id = $4::uuid and l.id = v.line_id and l.uom_id is null`,
      [D04_CARRY_KEYS.d83Uom, ids, uoms, tenantId],
    );
    const backupInserted = b.rowCount ?? 0;
    if (backupInserted !== plan.fixable.length) {
      throw new Error(`D-83 uom 备份计数不符：应备份 ${plan.fixable.length}，实备 ${backupInserted}，回滚`);
    }
    const u = await c.query(
      `update material_requisition_line l
          set uom_id = v.uom_id, row_version = l.row_version + 1, updated_at = now()
         from unnest($1::uuid[], $2::uuid[]) as v(line_id, uom_id)
        where l.tenant_id = $3 and l.id = v.line_id and l.uom_id is null`,
      [ids, uoms, tenantId],
    );
    if ((u.rowCount ?? 0) !== plan.fixable.length) {
      throw new Error(`D-83 uom 更新计数不符：应更新 ${plan.fixable.length}，实更 ${u.rowCount ?? 0}，回滚`);
    }
    const after = await c.query<{ nulls: string }>(
      `select count(*) filter (where uom_id is null)::text nulls from material_requisition_line where tenant_id = $1`,
      [tenantId],
    );
    const remainNull = Number(after.rows[0]?.nulls ?? 0);
    if (remainNull !== plan.noPrimaryUom) {
      throw new Error(`D-83 uom 复核不符：补后仍空 ${remainNull} ≠ 预期 ${plan.noPrimaryUom}，回滚`);
    }
    return { ...out, updated: plan.fixable.length, backupInserted, extra: { ...out.extra, remainNull } };
  });
}

/** 只读复核（补挂前后均可调用）。 */
export async function auditCarryBackfill(db: Db, tenantId: string): Promise<CarryAudit> {
  const p01 = await computeP01Plan(db, tenantId);
  const po = await db.query<{ keyed: string; map_rows: string }>(
    `select (select count(*) from production_order where tenant_id = $1 and sales_order_line_id is not null)::text keyed,
            (select count(*) from production_order_sales_line_map where tenant_id = $1)::text map_rows`,
    [tenantId],
  );
  const p02plan = await computeP02Plan(db, tenantId);
  const pol = await db.query<{ keyed: string }>(
    `select count(*)::text keyed from purchase_order_line where tenant_id = $1 and material_requisition_line_id is not null`,
    [tenantId],
  );
  const uomPlan = await computeD83UomPlan(db, tenantId);
  const b = await db.query<{ carry_key: string; n: string }>(
    `select carry_key, count(*)::text n from data_carry_backup where tenant_id = $1 and carry_key like 'D04-%' group by 1`,
    [tenantId],
  );
  const backups: Record<string, number> = {};
  for (const k of Object.values(D04_CARRY_KEYS)) backups[k] = 0;
  for (const r of b.rows) backups[r.carry_key] = Number(r.n);
  return {
    p01: {
      legacyRows: p01.legacyRows,
      mappedLegacyRows: p01.mappedLegacyRows,
      productionOrdersMatched: p01.singleOrderIds.length + p01.multiOrderIds.length,
      singleOrders: p01.singleOrderIds.length,
      multiOrders: p01.multiOrderIds.length,
      links: p01.links.length,
      keyed: Number(po.rows[0]?.keyed ?? 0),
      mapRows: Number(po.rows[0]?.map_rows ?? 0),
    },
    p02: {
      legacyRows: p02plan.legacyRows,
      sqdhPresent: p02plan.sqdhPresent,
      mrlMatched: p02plan.links.length,
      keyed: Number(pol.rows[0]?.keyed ?? 0),
      directNoSqdh: p02plan.directNoSqdh,
    },
    d83Uom: {
      totalLines: uomPlan.totalLines,
      uomNull: uomPlan.uomNull,
      uomFilled: uomPlan.totalLines - uomPlan.uomNull,
      itemNull: uomPlan.itemNull,
      fixable: uomPlan.fixable.length,
    },
    backups,
  };
}
