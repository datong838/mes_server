/**
 * deliveryYieldCarry.ts —— D01 交付与良率数据承接（D-07 / D-15 / D-85）
 *
 * 原则（Q0 已确认口径）：
 *   1) 良率：只承接老库 wlmz.qcRate 的非零真实值到 product_yield_standard；
 *      qcRate = 0（老窗体「0 代表 100%」）与 NULL 不补默认值、不编 100 或 0（待业务确认）。
 *   2) 分批交付：只做只读对照审计（fhdml/fhdnr 计划层、xsfhdml/xsfhdnr 实发层 vs 新 delivery/delivery_line）。
 *      业务确认「订单行 × fhrq × 计划数量」批次口径前不固化批次规则、不改写 delivery 层标记。
 *   3) 采购行价格：一次性回填主表三列（仅取各行唯一修订且 price_state=confirmed 的行）；
 *      pending 修订保持空；写备份（data_carry_backup）+ 事务 + 复核计数，不改历史修订原值。
 *
 * 全部函数可重跑幂等：重复执行不产生重复行、不重复涨 row_version。
 */
import type { Pool, PoolClient } from 'pg';

export const YIELD_CARRY_NOTE_PREFIX = 'D01 承接：老库 wlmz.qcRate 非零真实值（0/NULL 未补录，待业务确认）';
export const PURCHASE_CARRY_KEY = 'D85-purchase-line-price-v1';

type Q = Pool | PoolClient;

export interface YieldCarryOptions {
  tenantId: string;
  carryDate: string; // YYYY-MM-DD，承接生效日（老库 wlmz 无生效日期字段）
  dryRun?: boolean;
}

export interface YieldCarryResult {
  tenantId: string;
  carryDate: string;
  dryRun: boolean;
  sourceKind: 'legacy.full.wlmz';
  sourceRows: number;
  skippedNull: number;
  skippedZero: number;
  invalid: number;
  duplicateCodes: number;
  candidates: number;
  toInsert: number;
  toUpdate: number;
  unchanged: number;
  conflicts: number;
  inserted: number;
  updated: number;
  totalInTableAfter: number;
  sampleInserted: string[];
}

interface YieldRow {
  code: string;
  rate: number;
  sourceKey: string;
  name: string;
}

/**
 * 承接老库物料级成品率 wlmz.qcRate → product_yield_standard。
 * - 非零有效值（0 < qcRate <= 100）才写；0/NULL/非法值计数跳过；
 * - 同一物料多条时若值一致按一条处理，值冲突计入 duplicateCodes 并不任选；
 * - 已有同 key 行：一致则 unchanged；属于既有人工标准的冲突不计覆盖（conflicts）。
 */
export async function carryYieldStandards(pool: Pool, opts: YieldCarryOptions): Promise<YieldCarryResult> {
  const { tenantId, carryDate, dryRun = false } = opts;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(carryDate)) {
    throw new Error(`carryDate 必须是 YYYY-MM-DD，收到 ${carryDate}`);
  }
  const src = await pool.query<{ key: string; wlxh: string | null; qc: string | null; wlmc: string | null }>(
    `select key, doc->>'wlxh' wlxh, doc->>'qcRate' qc, doc->>'wlmc' wlmc
       from records_data
      where tenant_id = $1 and kind = 'legacy.full.wlmz'
      order by key`,
    [tenantId],
  );

  let skippedNull = 0;
  let skippedZero = 0;
  let invalid = 0;
  let duplicateCodes = 0;
  const byCode = new Map<string, YieldRow[]>();
  for (const r of src.rows) {
    const raw = r.qc === null || r.qc === undefined ? '' : String(r.qc).trim();
    if (raw === '') { skippedNull += 1; continue; }
    const n = Number(raw);
    if (!Number.isFinite(n)) { invalid += 1; continue; }
    if (n === 0) { skippedZero += 1; continue; }
    if (n < 0 || n > 100) { invalid += 1; continue; }
    const code = String(r.wlxh ?? r.key ?? '').trim();
    if (!code || code.length > 64) { invalid += 1; continue; }
    const list = byCode.get(code) ?? [];
    list.push({ code, rate: n, sourceKey: r.key, name: String(r.wlmc ?? '') });
    byCode.set(code, list);
  }

  const candidates: YieldRow[] = [];
  for (const list of byCode.values()) {
    const rates = new Set(list.map((x) => x.rate.toFixed(3)));
    if (rates.size > 1) { duplicateCodes += 1; continue; }
    candidates.push(list[0]);
  }

  const client = await pool.connect();
  try {
    await client.query('begin');
    const existingRows = await client.query<{ product_code: string; standard_rate: string; note: string | null }>(
      `select product_code, standard_rate::text standard_rate, note
         from product_yield_standard
        where tenant_id = $1 and effective_from = $2::date`,
      [tenantId, carryDate],
    );
    const existing = new Map(existingRows.rows.map((r) => [r.product_code, r]));

    const toInsert: YieldRow[] = [];
    const toUpdate: YieldRow[] = [];
    let unchanged = 0;
    let conflicts = 0;
    for (const c of candidates) {
      const ex = existing.get(c.code);
      if (!ex) { toInsert.push(c); continue; }
      const sameRate = Number(ex.standard_rate) === c.rate;
      const ours = String(ex.note ?? '').startsWith(YIELD_CARRY_NOTE_PREFIX);
      if (sameRate && ours) { unchanged += 1; continue; }
      if (!ours) { conflicts += 1; continue; }
      toUpdate.push(c);
    }

    let inserted = 0;
    let updated = 0;
    if (!dryRun) {
      for (const row of toInsert) {
        await client.query(
          `insert into product_yield_standard
             (tenant_id, product_code, standard_rate, tolerance_pp, effective_from, note)
           values ($1, $2, $3, null, $4::date, $5)
           on conflict (tenant_id, product_code, effective_from) do update
             set standard_rate = excluded.standard_rate,
                 note = excluded.note,
                 updated_at = now(),
                 row_version = product_yield_standard.row_version + 1`,
          [tenantId, row.code, row.rate, carryDate, YIELD_CARRY_NOTE_PREFIX],
        );
        inserted += 1;
      }
      for (const row of toUpdate) {
        const r = await client.query(
          `update product_yield_standard
              set standard_rate = $3,
                  note = $4,
                  updated_at = now(),
                  row_version = row_version + 1
            where tenant_id = $1 and product_code = $2 and effective_from = $5::date
              and (standard_rate is distinct from $3::numeric or note is distinct from $4)`,
          [tenantId, row.code, row.rate, YIELD_CARRY_NOTE_PREFIX, carryDate],
        );
        updated += Number(r.rowCount ?? 0);
      }
    }

    const cnt = await client.query<{ c: string }>(
      `select count(*)::text c from product_yield_standard where tenant_id = $1`,
      [tenantId],
    );
    const totalInTableAfter = Number(cnt.rows[0]?.c ?? 0) + (dryRun ? toInsert.length : 0);
    await client.query('commit');
    return {
      tenantId, carryDate, dryRun,
      sourceKind: 'legacy.full.wlmz',
      sourceRows: src.rows.length,
      skippedNull, skippedZero, invalid, duplicateCodes,
      candidates: candidates.length,
      toInsert: toInsert.length,
      toUpdate: toUpdate.length,
      unchanged, conflicts,
      inserted, updated,
      totalInTableAfter,
      sampleInserted: toInsert.slice(0, 5).map((x) => `${x.code}=${x.rate}`),
    };
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export interface PurchaseBackfillOptions {
  tenantId: string;
  dryRun?: boolean;
}

export interface PurchaseBackfillResult {
  tenantId: string;
  dryRun: boolean;
  carryKey: string;
  scannedLines: number;
  revisionRows: number;
  confirmedRevisions: number;
  pendingRevisions: number;
  candidates: number;
  alreadyConfirmed: number;
  pendingLeaveEmpty: number;
  invalid: number;
  updated: number;
  backedUp: number;
  confirmedBefore: number;
  pendingBefore: number;
  confirmedAfter: number;
  pendingAfter: number;
  sampleIds: string[];
}

interface LineRow {
  id: string;
  price_state: string;
  unit_price: string | null;
  tax_rate: string | null;
  current_commercial_revision_id: string | null;
}
interface RevRow {
  rev_id: string;
  rev_state: string;
  rev_price: string | null;
  rev_tax: string | null;
}

/**
 * D-85：一次性把「各行唯一修订且 confirmed」的价格回填 purchase_order_line 主表三列。
 * - 只处理主表 pending 且 unit_price/current_commercial_revision_id 为空的行；
 * - 每行修订数 ≠ 1 或修订状态/数值异常 → 计入 invalid 不猜；
 * - pending 修订保持空；confirmed 但缺价/税越界不写（由 CHECK 兜底）；
 * - 先写 data_carry_backup 原值证据，再批量 update，事务内校验前后计数一致。
 */
export async function backfillPurchaseLinePrices(pool: Pool, opts: PurchaseBackfillOptions): Promise<PurchaseBackfillResult> {
  const { tenantId, dryRun = false } = opts;
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`D01:${tenantId}`]);

    const before = await client.query<{ confirmed: string; pending: string }>(
      `select count(*) filter (where price_state='confirmed')::text confirmed,
              count(*) filter (where price_state='pending')::text pending
         from purchase_order_line where tenant_id = $1`,
      [tenantId],
    );
    const confirmedBefore = Number(before.rows[0]?.confirmed ?? 0);
    const pendingBefore = Number(before.rows[0]?.pending ?? 0);

    const lineRes = await client.query<LineRow>(
      `select id::text id, price_state, unit_price::text unit_price, tax_rate::text tax_rate,
              current_commercial_revision_id::text current_commercial_revision_id
         from purchase_order_line where tenant_id = $1
        order by id`,
      [tenantId],
    );
    const revRes = await client.query<RevRow & { line_id: string }>(
      `select r.purchase_order_line_id::text line_id, r.id::text rev_id, r.price_state rev_state,
              r.unit_price::text rev_price, r.tax_rate::text rev_tax
         from purchase_commercial_revision r
         join purchase_order_line l on l.id = r.purchase_order_line_id and l.tenant_id = r.tenant_id
        where r.tenant_id = $1`,
      [tenantId],
    );
    const revByLine = new Map<string, RevRow[]>();
    for (const r of revRes.rows) {
      const list = revByLine.get(r.line_id) ?? [];
      list.push(r);
      revByLine.set(r.line_id, list);
    }

    let candidates: Array<{ id: string; price: string; tax: string; revId: string; before: Record<string, unknown>; after: Record<string, unknown> }> = [];
    let alreadyConfirmed = 0;
    let pendingLeaveEmpty = 0;
    let invalid = 0;
    let confirmedRevisions = 0;
    let pendingRevisions = 0;
    for (const rev of revRes.rows) {
      if (rev.rev_state === 'confirmed') confirmedRevisions += 1;
      else if (rev.rev_state === 'pending') pendingRevisions += 1;
    }

    for (const line of lineRes.rows) {
      const revs = revByLine.get(line.id) ?? [];
      if (line.price_state === 'confirmed') {
        if (line.unit_price !== null && line.current_commercial_revision_id !== null) { alreadyConfirmed += 1; continue; }
        invalid += 1;
        continue;
      }
      if (line.price_state !== 'pending') { invalid += 1; continue; }
      // 主表 pending：价格三列应为空（CHECK 已保证），若有脏值不覆盖
      if (line.unit_price !== null || line.tax_rate !== null || line.current_commercial_revision_id !== null) {
        invalid += 1;
        continue;
      }
      if (revs.length !== 1) { invalid += 1; continue; }
      const rev = revs[0];
      if (rev.rev_state === 'pending') { pendingLeaveEmpty += 1; continue; }
      if (rev.rev_state !== 'confirmed') { invalid += 1; continue; }
      if (rev.rev_price === null || rev.rev_tax === null) { invalid += 1; continue; }
      const price = Number(rev.rev_price);
      const tax = Number(rev.rev_tax);
      if (!Number.isFinite(price) || price < 0 || !Number.isFinite(tax) || tax < 0 || tax > 1) {
        invalid += 1;
        continue;
      }
      candidates.push({
        id: line.id,
        price: String(rev.rev_price),
        tax: String(rev.rev_tax),
        revId: rev.rev_id,
        before: {
          price_state: line.price_state,
          unit_price: line.unit_price,
          tax_rate: line.tax_rate,
          current_commercial_revision_id: line.current_commercial_revision_id,
        },
        after: {
          price_state: 'confirmed',
          unit_price: rev.rev_price,
          tax_rate: rev.rev_tax,
          current_commercial_revision_id: rev.rev_id,
        },
      });
    }

    let updated = 0;
    let backedUp = 0;
    if (!dryRun && candidates.length > 0) {
      const backupPayload = JSON.stringify(candidates.map((c) => ({
        id: c.id, before_doc: c.before, after_doc: c.after,
      })));
      const b = await client.query(
        `insert into data_carry_backup (tenant_id, carry_key, table_name, row_id, before_doc, after_doc)
         select $1, $2, 'purchase_order_line', t.id::text, t.before_doc, t.after_doc
           from jsonb_to_recordset($3::jsonb) as t(id uuid, before_doc jsonb, after_doc jsonb)`,
        [tenantId, PURCHASE_CARRY_KEY, backupPayload],
      );
      backedUp = Number(b.rowCount ?? 0);

      const updatePayload = JSON.stringify(candidates.map((c) => ({
        id: c.id, price: c.price, tax: c.tax, rev: c.revId,
      })));
      const u = await client.query(
        `update purchase_order_line l
            set unit_price = t.price,
                tax_rate = t.tax,
                current_commercial_revision_id = t.rev,
                price_state = 'confirmed',
                updated_at = now(),
                row_version = l.row_version + 1
           from jsonb_to_recordset($2::jsonb) as t(id uuid, price numeric, tax numeric, rev uuid)
          where l.tenant_id = $1 and l.id = t.id
            and l.price_state = 'pending' and l.unit_price is null
            and l.current_commercial_revision_id is null`,
        [tenantId, updatePayload],
      );
      updated = Number(u.rowCount ?? 0);
      if (updated !== candidates.length) {
        throw new Error(`回填行数不一致：计划 ${candidates.length} 行，实际更新 ${updated} 行，已回滚`);
      }
    }

    const after = await client.query<{ confirmed: string; pending: string }>(
      `select count(*) filter (where price_state='confirmed')::text confirmed,
              count(*) filter (where price_state='pending')::text pending
         from purchase_order_line where tenant_id = $1`,
      [tenantId],
    );
    const confirmedAfter = Number(after.rows[0]?.confirmed ?? 0);
    const pendingAfter = Number(after.rows[0]?.pending ?? 0);
    if (!dryRun && (confirmedAfter !== confirmedBefore + updated || pendingAfter !== pendingBefore - updated)) {
      throw new Error(`回填前后计数不一致：confirmed ${confirmedBefore}→${confirmedAfter}，pending ${pendingBefore}→${pendingAfter}，已回滚`);
    }
    await client.query('commit');
    return {
      tenantId, dryRun, carryKey: PURCHASE_CARRY_KEY,
      scannedLines: lineRes.rowCount ?? lineRes.rows.length,
      revisionRows: revRes.rows.length,
      confirmedRevisions, pendingRevisions,
      candidates: candidates.length,
      alreadyConfirmed, pendingLeaveEmpty, invalid,
      updated, backedUp,
      confirmedBefore, pendingBefore,
      confirmedAfter: dryRun ? confirmedBefore + candidates.length : confirmedAfter,
      pendingAfter: dryRun ? pendingBefore - candidates.length : pendingAfter,
      sampleIds: candidates.slice(0, 5).map((c) => c.id),
    };
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export interface DeliveryAuditResult {
  tenantId: string;
  legacy: {
    fhdmlHeaders: number;
    fhdnrLines: number;
    xsfhdmlHeaders: number;
    xsfhdnrLines: number;
    xsfhdFlowRows: number;
    xsfhdFlowWithBatch: number;
    xsfhdFlowWithPosition: number;
    fhdnrClosed: number;
    fhdnrMultiPlan: number;
    xsfhdnrWithRef: number;
  };
  target: {
    deliveryHeaders: number;
    deliveryLines: number;
    byShipmentKind: Record<string, number>;
    byStatus: Record<string, number>;
  };
  header: {
    expectedUnion: number;
    mergedNos: number;
    fhdmlMatched: number;
    xsfhdmlMatched: number;
    fhdmlMissing: string[];
    xsfhdmlMissing: string[];
    deliveryNotInLegacy: string[];
  };
  lines: {
    legacyLineTotal: number;
    targetLineTotal: number;
    netMissingRows: number;
    matched: number;
    missingFhdnr: number;
    missingXsfhdnr: number;
    missingFhdnrSample: string[];
    missingXsfhdnrSample: string[];
    extraDeliveryLines: number;
  };
  uncarried: {
    xsfhdFlow: number;
    missingFhdnr: number;
    missingXsfhdnr: number;
  };
  notes: string[];
}

function qtyKey(deliveryNo: string, qty: unknown): string {
  const n = Number(qty);
  return `${deliveryNo}|${Number.isFinite(n) ? n.toFixed(3) : String(qty)}`;
}

/**
 * D-07 分批交付两层只读对照审计：
 * 老库计划层 fhdml/fhdnr 与实发层 xsfhdml/xsfhdnr（+ xsfhdFlow）对比新库 delivery/delivery_line。
 * 只读，不修改任何数据；输出差异计数与样例，作为业务确认批次口径前的可审计清单。
 */
export async function auditDeliveryCarry(pool: Pool, tenantId: string): Promise<DeliveryAuditResult> {
  const q = async <T extends Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    (await pool.query<T>(sql, args)).rows;

  const fhdml = await q<{ key: string }>(
    `select key from records_data where tenant_id=$1 and kind='legacy.full.fhdml' order by key`, [tenantId]);
  const fhdnr = await q<{ key: string; fhdh: string | null; fhsl: string | null; fhdzt: string | null }>(
    `select key, doc->>'fhdh' fhdh, doc->>'fhsl' fhsl, doc->>'fhdzt' fhdzt
       from records_data where tenant_id=$1 and kind='legacy.full.fhdnr' order by key`, [tenantId]);
  const xsfhdml = await q<{ key: string }>(
    `select key from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml' order by key`, [tenantId]);
  const xsfhdnr = await q<{ key: string; xh: string | null; fhsl: string | null; ref: string | null }>(
    `select key, doc->>'xsfhdh' xh, doc->>'fhsl' fhsl, doc->>'jhfhdh' ref
       from records_data where tenant_id=$1 and kind='legacy.full.xsfhdnr' order by key`, [tenantId]);
  const flow = await q<{ has_ph: string; has_pos: string; total: string }>(
    `select count(*)::text total,
            count(*) filter (where coalesce(doc->>'ph','') <> '')::text has_ph,
            count(*) filter (where coalesce(doc->>'storePosition','') <> '')::text has_pos
       from records_data where tenant_id=$1 and kind='legacy.full.xsfhdFlow'`, [tenantId]);
  const multi = await q<{ c: string }>(
    `select count(*)::text c from (
       select doc->>'ddbh' ddbh, doc->>'ddhc' ddhc, doc->>'wldm' wldm
         from records_data where tenant_id=$1 and kind='legacy.full.fhdnr'
        group by 1,2,3 having count(*) >= 2) t`, [tenantId]);

  const deliveries = await q<{ delivery_no: string; shipment_kind: string | null; status: string | null }>(
    `select delivery_no, shipment_kind, status from delivery where tenant_id=$1`, [tenantId]);
  const deliveryLines = await q<{ delivery_no: string; quantity: string | null }>(
    `select d.delivery_no, l.quantity::text quantity
       from delivery_line l join delivery d on d.id=l.delivery_id and d.tenant_id=l.tenant_id
      where l.tenant_id=$1`, [tenantId]);

  const deliveryNos = new Set(deliveries.map((d) => d.delivery_no));
  const fhdmlSet = new Set(fhdml.map((x) => x.key));
  const xsfhdmlSet = new Set(xsfhdml.map((x) => x.key));

  const merged = [...fhdmlSet].filter((k) => xsfhdmlSet.has(k));
  const expectedUnion = new Set([...fhdmlSet, ...xsfhdmlSet]);
  const fhdmlMissing = [...fhdmlSet].filter((k) => !deliveryNos.has(k)).slice(0, 20);
  const xsfhdmlMissing = [...xsfhdmlSet].filter((k) => !deliveryNos.has(k)).slice(0, 20);
  const deliveryNotInLegacy = [...deliveryNos].filter((k) => !expectedUnion.has(k)).slice(0, 20);

  const actualCounts = new Map<string, number>();
  for (const l of deliveryLines) {
    const key = qtyKey(l.delivery_no, l.quantity);
    actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1);
  }
  let matched = 0;
  let missingFhdnr = 0;
  let missingXsfhdnr = 0;
  const missingFhdnrSample: string[] = [];
  const missingXsfhdnrSample: string[] = [];
  const consume = (deliveryNo: string, qty: unknown): boolean => {
    const key = qtyKey(deliveryNo, qty);
    const left = actualCounts.get(key) ?? 0;
    if (left > 0) { actualCounts.set(key, left - 1); return true; }
    return false;
  };
  for (const l of fhdnr) {
    if (l.fhdh && consume(l.fhdh, l.fhsl)) { matched += 1; continue; }
    missingFhdnr += 1;
    if (missingFhdnrSample.length < 10) missingFhdnrSample.push(l.key);
  }
  for (const l of xsfhdnr) {
    if (l.xh && consume(l.xh, l.fhsl)) { matched += 1; continue; }
    missingXsfhdnr += 1;
    if (missingXsfhdnrSample.length < 10) missingXsfhdnrSample.push(l.key);
  }
  let extraDeliveryLines = 0;
  for (const n of actualCounts.values()) extraDeliveryLines += n;

  const byShipmentKind: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  for (const d of deliveries) {
    byShipmentKind[String(d.shipment_kind ?? '(null)')] = (byShipmentKind[String(d.shipment_kind ?? '(null)')] ?? 0) + 1;
    byStatus[String(d.status ?? '(null)')] = (byStatus[String(d.status ?? '(null)')] ?? 0) + 1;
  }

  return {
    tenantId,
    legacy: {
      fhdmlHeaders: fhdml.length,
      fhdnrLines: fhdnr.length,
      xsfhdmlHeaders: xsfhdml.length,
      xsfhdnrLines: xsfhdnr.length,
      xsfhdFlowRows: Number(flow[0]?.total ?? 0),
      xsfhdFlowWithBatch: Number(flow[0]?.has_ph ?? 0),
      xsfhdFlowWithPosition: Number(flow[0]?.has_pos ?? 0),
      fhdnrClosed: fhdnr.filter((x) => String(x.fhdzt ?? '') === '1').length,
      fhdnrMultiPlan: Number(multi[0]?.c ?? 0),
      xsfhdnrWithRef: xsfhdnr.filter((x) => String(x.ref ?? '') !== '').length,
    },
    target: {
      deliveryHeaders: deliveries.length,
      deliveryLines: deliveryLines.length,
      byShipmentKind,
      byStatus,
    },
    header: {
      expectedUnion: expectedUnion.size,
      mergedNos: merged.length,
      fhdmlMatched: fhdml.length - fhdmlMissing.length,
      xsfhdmlMatched: xsfhdml.length - xsfhdmlMissing.length,
      fhdmlMissing,
      xsfhdmlMissing,
      deliveryNotInLegacy,
    },
    lines: {
      legacyLineTotal: fhdnr.length + xsfhdnr.length,
      targetLineTotal: deliveryLines.length,
      netMissingRows: fhdnr.length + xsfhdnr.length - deliveryLines.length,
      matched,
      missingFhdnr,
      missingXsfhdnr,
      missingFhdnrSample,
      missingXsfhdnrSample,
      extraDeliveryLines,
    },
    uncarried: {
      xsfhdFlow: Number(flow[0]?.total ?? 0),
      missingFhdnr,
      missingXsfhdnr,
    },
    notes: [
      '只读对照：未修改 delivery/delivery_line，未固化批次规则；批次口径「订单行 × fhrq × 计划数量」待业务确认后固化。',
      '新库 delivery.shipment_kind 现仅允许 notice/direct（CHECK 约束），老库实发层 xsfhdml 与新库同号合并在同一 delivery 上，重标 shipment_kind 需另立字段/迁移并经业务确认，本卡不改写。',
      'xsfhdFlow（批号/库位）在新 delivery_line 无对应列，未承接，逐条列于 uncarried。',
      'lines.matched/missing* 按（发货单号+数量）多重集比对，是数量口径差异信号；老承载曾取已发数/聚合，单号+数量未匹配不等于缺行真值。净行数差 netMissingRows = 老库两层行数 − 新库 delivery_line 行数，是未承接行数上界；行级精确回溯需新表补 jhfhdh/jhfhdhc/fhdzt 列（待业务确认批次口径后做）。',
    ],
  };
}
