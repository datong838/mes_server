/**
 * purchase-flow.page.ts —— 采购域 11 条"前端已写死、后端空着"的路径
 *
 * 对应页面（前端路径已固定，本模块严格对齐）：
 *   purchaseArrivalDifferenceWorkspace  → purchase/arrival-difference(+resolve)
 *   purchaseDelayHandoff                → purchase/delay/list(+handoff)
 *   purchaseDemandAllocation            → purchase/demand/pending(+allocate) / purchase/adoptSupplierQuotation
 *   purchaseOrderReviewDraft            → purchase/orders/review
 *   purchaseRevision                    → purchase/revision
 *   purchaseRuleSimulation              → purchase/rule/simulate
 *   purchaseTaskRoute                   → purchase-task-route
 *
 * ## 真实数据（全部实测行数）
 *   cljhcgdml 4,069 单 / cljhcgdnr 9,209 行（cgsl 订购、shsl 累计收货、cgqx 要求到货）
 *   materialNeedCata 4,328 单 / materialNeedDetails 9,408 行（needQuantity 需求、auditQuantity 批复）
 *
 * ## 三组实测数字（决定这些页面填得满不满）
 *   · **收货差异 938 行**：`shsl > cgsl`（超收）。老系统不拦超收，只记下来。
 *   · **逾期 688 行**：`cgqx < 今天` 且 `shsl < cgsl`。这是"采购延迟"页的真实底数。
 *   · **待分配需求**：`iState='05'`（已批）9,018 行里，`hasBuyFlag` 为 null 的 8,850 行
 *     —— 即"批了但没标记已买"。老系统靠人工标记，没标就等于没买。
 *
 * ## 两条不猜
 *   ① `iState` 值域 01/02/03/04/05 库内无字典；`05` 是"已批复"这一点由 auditQuantity 填充率
 *      （9,295/9,408）与 iState=05 的 9,018 行高度重合验证，其余值不做语义断言。
 *   ② `hasBuyFlag` 三态 null/0/1 里 null 占 94%——不把 null 当"未买"，而是在待分配列表里
 *      用 `buyFlagMissing` 显式标出，让业务自己决定是否视为未买。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface PurchaseFlowRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const PURCHASE_FLOW_PAGES: PurchaseFlowRouteDef[] = [
  { path: 'purchase/arrival-difference', method: 'GET', kind: 'query' },
  { path: 'purchase/arrival-difference/resolve', method: 'POST', kind: 'command' },
  { path: 'purchase/delay/list', method: 'GET', kind: 'query' },
  { path: 'purchase/delay/handoff', method: 'POST', kind: 'command' },
  { path: 'purchase/demand/pending', method: 'GET', kind: 'query' },
  { path: 'purchase/demand/allocate', method: 'POST', kind: 'command' },
  { path: 'purchase/adoptSupplierQuotation', method: 'POST', kind: 'command' },
  { path: 'purchase/orders/review', method: 'POST', kind: 'command' },
  { path: 'purchase/revision', method: 'GET', kind: 'query' },
  { path: 'purchase/revision', method: 'POST', kind: 'command' },
  { path: 'purchase/rule/simulate', method: 'POST', kind: 'command' },
  { path: 'purchase-task-route', method: 'GET', kind: 'query' },
];

export const KIND_ARRIVAL_RESOLUTION = 'arrivalDifferenceResolution';
export const KIND_PURCHASE_DELAY = 'purchaseDelayHandoff';
export const KIND_DEMAND_ALLOCATION = 'purchaseDemandAllocation';
export const KIND_PRICE_REVISION = 'purchasePriceRevision';

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = (input as { body?: unknown })?.body;
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createPurchaseFlowHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 到货差异：超收 938 / 短收（按行算差）───────────────────
  routes.set('GET purchase/arrival-difference', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const status = str(query?.status);
    const kw = str(query?.keyword);
    // 差异 = 累计收货 - 订购量；不为 0 的都是差异行（老系统不拦）
    const where = [
      'tenant_id=$1',
      "kind='legacy.full.cljhcgdnr'",
      `coalesce(nullif(doc->>'shsl','')::numeric,0) <> coalesce(nullif(doc->>'cgsl','')::numeric,0)`,
      `coalesce(nullif(doc->>'shsl','')::numeric,0) > 0`,
    ];
    const args: unknown[] = [tenantId];
    if (kw) {
      args.push(`%${kw}%`);
      where.push(`(coalesce(doc->>'cgdh','') ilike $${args.length} or coalesce(doc->>'wlgg','') ilike $${args.length})`);
    }
    const whereSql = where.join(' and ');
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where ${whereSql}
        order by doc->>'cgdh' desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where ${whereSql}`, args);
    const store = storeOf();
    const resolved = await store.list<Record<string, unknown>>(KIND_ARRIVAL_RESOLUTION, { limit: 5000 });
    const resMap = new Map(resolved.map((r) => [r.key, r.doc]));

    const items = rows.rows.map((r, i) => {
      const d = r.doc;
      const diffId = `${String(d.cgdh ?? '').trim()}-${String(d.cx ?? i + 1)}`;
      const expected = n(d.cgsl);
      const arrived = n(d.shsl);
      const difference = round2(arrived - expected);
      const done = resMap.get(diffId) as { resolution?: string; status?: string } | undefined;
      const st = done ? (done.status === 'resolved' ? 'RESOLVED' : 'PENDING')
        : difference > 0 ? 'OVER' : 'SHORT';
      return {
        diffId,
        batchNo: String(d.ph ?? '').trim(),
        purchaseOrderNo: String(d.cgdh ?? '').trim(),
        materialCode: String(d.cldm ?? ''),
        materialName: String(d.wlgg ?? ''),
        unit: String(d.jldw ?? ''),
        expectedQty: expected,
        arrivedQty: arrived,
        differenceQty: difference,
        differenceRate: expected > 0 ? Math.round((difference / expected) * 10000) / 100 : 0,
        supplierCode: String(d.khdm ?? ''),
        status: st,
        resolution: done?.resolution ?? null,
      };
    }).filter((x) => (status && status !== 'ALL' ? x.status === status : true));

    return { items, total: Number(total.rows[0]?.c ?? 0), page, pageSize };
  });

  routes.set('POST purchase/arrival-difference/resolve', async (input) => {
    const b = bodyOf(input);
    const diffId = need(str(b.diffId), 'diffId');
    const resolution = need(str(b.resolution), 'resolution');
    if (!['accept', 'return', 'replenish', 'writeoff'].includes(resolution)) {
      throw pageFail('INVALID_RESOLUTION', `resolution 只能是 accept/return/replenish/writeoff：${resolution}`, 400);
    }
    const [orderNo, lineNo] = diffId.split('-');
    const hit = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and btrim(doc->>'cgdh')=$2 and (doc->>'cx')=$3 limit 1`,
      [currentTenantId(), orderNo ?? '', String(n(lineNo))]);
    if (!hit.rowCount) throw pageFail('NOT_FOUND', `采购行 ${diffId} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_ARRIVAL_RESOLUTION, diffId);
    if (existing && String(existing.doc.resolution) === resolution) {
      return { ...existing.doc, diffId, replayed: true };
    }
    const doc = {
      diffId, resolution,
      remark: str(b.remark) ?? '',
      expectedQty: n(hit.rows[0].doc.cgsl),
      arrivedQty: n(hit.rows[0].doc.shsl),
      status: 'resolved',
      resolvedAt: new Date().toISOString(), resolvedBy: currentTenantId(),
      version: String(Number(existing?.doc.version ?? 0) + 1),
      _legacyRef: { kind: 'legacy.full.cljhcgdnr', key: `${orderNo}#${String(hit.rows[0].doc.cx)}` },
    };
    await store.put(KIND_ARRIVAL_RESOLUTION, diffId, doc);
    return { ...doc, diffId };
  });

  // ── 2) 采购延迟：688 行逾期（cgqx 过期未收满）────────────────
  routes.set('GET purchase/delay/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const today = new Date().toISOString().slice(0, 10);
    const supplier = str(query?.supplierId);
    const where = [
      'tenant_id=$1',
      "kind='legacy.full.cljhcgdnr'",
      `coalesce(doc->>'cgqx','') <> ''`,
      `left(doc->>'cgqx',10) < $2`,
      `coalesce(nullif(doc->>'shsl','')::numeric,0) < coalesce(nullif(doc->>'cgsl','')::numeric,0)`,
    ];
    const args: unknown[] = [tenantId, today];
    if (supplier) {
      args.push(supplier);
      where.push(`doc->>'khdm' = $${args.length}`);
    }
    const whereSql = where.join(' and ');
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where ${whereSql}
        order by left(doc->>'cgqx',10) asc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where ${whereSql}`, args);
    const store = storeOf();
    // 2026-12-05：供应商名原为写死的 ''（整列空）→ 按 khdm 查客户/供应商主数据
    const supR = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'khdm','') code, coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`,
      [currentTenantId()]);
    const supMap = new Map(supR.rows.map((x) => [x.code, x.name]));
    const handoffs = await store.list<Record<string, unknown>>(KIND_PURCHASE_DELAY, { limit: 5000 });
    const hMap = new Map(handoffs.map((h) => [h.key, h.doc]));
    const todayMs = Date.parse(today);
    const items = rows.rows.map((r, i) => {
      const d = r.doc;
      const orderNo = String(d.cgdh ?? '').trim();
      const due = String(d.cgqx ?? '').slice(0, 10);
      const delayDays = due ? Math.max(0, Math.floor((todayMs - Date.parse(due)) / 86400000)) : 0;
      const h = hMap.get(`${orderNo}-${String(d.cx)}`) as { handoffId?: string; createdAt?: string } | undefined;
      return {
        orderId: `${orderNo}-${String(d.cx ?? i + 1)}`,
        orderNo,
        supplierId: String(d.khdm ?? ''),
        supplierName: supMap.get(String(d.khdm ?? '')) ?? '',
        materialName: String(d.wlgg ?? ''),
        expectedArrivalDate: due,
        delayDays,
        remainQty: round2(n(d.cgsl) - n(d.shsl)),
        status: h ? 'HANDED_OFF' : 'DELAYED',
        handoffId: h?.handoffId ?? null,
      };
    });
    return { items, total: Number(total.rows[0]?.c ?? 0), page, pageSize };
  });

  routes.set('POST purchase/delay/handoff', async (input) => {
    const b = bodyOf(input);
    const orderId = need(str(b.orderId), 'orderId');
    const operator = str(b.operator) ?? currentTenantId();
    const [orderNo, lineNo] = orderId.split('-');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and btrim(doc->>'cgdh')=$2 and (doc->>'cx')=$3`,
      [currentTenantId(), orderNo ?? '', String(n(lineNo))]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `采购行 ${orderId} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_PURCHASE_DELAY, orderId);
    if (existing) {
      return { handoffId: orderId, orderId, createdAt: existing.doc.createdAt, idempotent: true };
    }
    const createdAt = new Date().toISOString();
    await store.insert(KIND_PURCHASE_DELAY, orderId, {
      handoffId: orderId, orderId, operator,
      remark: str(b.remark) ?? '',
      createdAt, version: '1',
      _legacyRef: { kind: 'legacy.full.cljhcgdnr', key: orderId },
    });
    return { handoffId: orderId, orderId, createdAt, idempotent: false };
  });

  // ── 3) 待分配需求：iState=05 已批 + 未标记已买 ────────────────
  routes.set('GET purchase/demand/pending', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const includeBought = str(query?.includeBought) === '1';
    const where = [
      'd.tenant_id=$1',
      "d.kind='legacy.full.materialNeedDetails'",
      `coalesce(d.doc->>'iState','') = '05'`,
    ];
    const args: unknown[] = [tenantId];
    if (!includeBought) where.push(`coalesce(d.doc->>'hasBuyFlag','') <> '1'`);
    if (kw) {
      args.push(`%${kw}%`);
      where.push(`(coalesce(d.doc->>'cldm','') ilike $${args.length} or coalesce(d.doc->>'wlgg','') ilike $${args.length} or coalesce(d.doc->>'sqdh','') ilike $${args.length})`);
    }
    const whereSql = where.join(' and ');
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select d.doc from records_data d where ${whereSql}
        order by d.doc->>'needDate' asc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data d where ${whereSql}`, args);
    // 需求单头（取申请部门与申请人）
    const heads = await pool.query<{ sqdh: string; sqbm: string; sqrq: string }>(
      `select btrim(coalesce(doc->>'sqdh','')) sqdh, coalesce(doc->>'sqbm','') sqbm,
              coalesce(doc->>'sqrq','') sqrq
         from records_data where tenant_id=$1 and kind='legacy.full.materialNeedCata'`, [tenantId]);
    const headMap = new Map(heads.rows.map((h) => [h.sqdh, h]));
    const store = storeOf();
    const allocs = await store.list<Record<string, unknown>>(KIND_DEMAND_ALLOCATION, { limit: 5000 });
    const allocMap = new Map(allocs.map((a) => [a.key, a.doc]));

    // 物料主数据（名称/规格/单位）：materialNeedDetails 只有 cldm + wlgg，没有名称与单位
    // 2026-12-08 修 D-30/D-32：原来 materialName 取的是 wlgg（规格，且多为 null），unit 写死 'kg'。
    const codes = Array.from(new Set(rows.rows.map((r) => String(r.doc.cldm ?? '').trim()).filter(Boolean)));
    const matRows = codes.length
      ? (await pool.query<{ cldm: string; clmc: string; gg: string; jldw: string }>(
          `select btrim(doc->>'cldm') cldm, coalesce(doc->>'clmc','') clmc,
                  coalesce(doc->>'gg','') gg, coalesce(doc->>'jldw','') jldw
             from records_data
            where tenant_id=$1 and kind='legacy.full.pubclxx' and doc->>'cldm' = any($2::text[])`,
          [tenantId, codes],
        )).rows
      : [];
    const matMap = new Map(matRows.map((m) => [m.cldm, m]));

    const items = rows.rows.map((r, i) => {
      const d = r.doc;
      const sqdh = String(d.sqdh ?? '').trim();
      const demandId = `${sqdh}-${String(d.cx ?? i + 1)}`;
      const alloc = allocMap.get(demandId) as { status?: string } | undefined;
      const mat = matMap.get(String(d.cldm ?? '').trim());
      const requiredDate = String(d.needDate ?? '').slice(0, 10);
      return {
        demandId,
        demandNo: sqdh,
        materialCode: String(d.cldm ?? ''),
        materialName: mat?.clmc ?? '',
        spec: mat?.gg ?? String(d.wlgg ?? ''),
        quantity: round2(n(d.auditQuantity) || n(d.needQuantity)),
        needQuantity: round2(n(d.needQuantity)),
        auditedQuantity: round2(n(d.auditQuantity)),
        unit: mat?.jldw ?? '',
        requiredDate,
        // 老库原值脏：需求日出现 2006 年（D-31）。不猜不改数，只标出来
        dateSuspect: /^\d{4}/.test(requiredDate) && Number(requiredDate.slice(0, 4)) < 2010,
        departmentCode: headMap.get(sqdh)?.sqbm ?? '',
        requestedOn: headMap.get(sqdh)?.sqrq ?? '',
        // null 占 94%，不能当"未买"，单列标出
        buyFlagMissing: String(d.hasBuyFlag ?? '') === '',
        status: alloc ? String(alloc.status ?? 'PENDING') : 'PENDING',
      };
    });
    return {
      items, total: Number(total.rows[0]?.c ?? 0), page, pageSize,
      note: 'iState=05（已批复）且 hasBuyFlag<>1；buyFlagMissing=true 表示现有系统从未标记是否已买（占 94%）',
    };
  });

  routes.set('POST purchase/demand/allocate', async (input) => {
    const b = bodyOf(input);
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[])
      : (str(b.demandId) ? [{ demandId: str(b.demandId), supplierId: str(b.supplierId), allocateQuantity: n(b.allocateQuantity), quotationId: str(b.quotationId) }] : []);
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '分配至少一行', 400);
    const store = storeOf();
    const results: Array<Record<string, unknown>> = [];
    for (const [i, l] of rawLines.entries()) {
      const demandId = need(str(l.demandId), `lines[${i}].demandId`);
      const qty = n(l.allocateQuantity);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${i}].allocateQuantity 必须 > 0`, 400);
      const [sqdh, cx] = demandId.split('-');
      const hit = await pool.query<{ doc: Record<string, unknown> }>(
        `select doc from records_data where tenant_id=$1 and kind='legacy.full.materialNeedDetails'
            and btrim(doc->>'sqdh')=$2 and (doc->>'cx')=$3 limit 1`,
        [currentTenantId(), sqdh ?? '', String(n(cx))]);
      if (!hit.rowCount) throw pageFail('DEMAND_NOT_FOUND', `需求行 ${demandId} 不存在`, 404);
      const audited = n(hit.rows[0].doc.auditQuantity) || n(hit.rows[0].doc.needQuantity);
      if (qty > audited) {
        throw pageFail('OVER_ALLOCATE', `需求 ${demandId} 批复量 ${audited}，分配 ${qty} 超量`, 409);
      }
      const allocationId = `${demandId}:${str(l.supplierId) ?? ''}`;
      await store.put(KIND_DEMAND_ALLOCATION, demandId, {
        allocationId, demandId, demandNo: sqdh ?? '',
        supplierId: str(l.supplierId) ?? '',
        quotationId: str(l.quotationId) ?? '',
        allocateQuantity: round2(qty),
        auditedQuantity: round2(audited),
        status: qty >= audited ? 'ALLOCATED' : 'PARTIAL',
        allocatedAt: new Date().toISOString(), allocatedBy: currentTenantId(),
        version: '1',
        _legacyRef: { kind: 'legacy.full.materialNeedDetails', key: `${sqdh}#${String(hit.rows[0].doc.cx)}` },
      });
      results.push({ allocationId, demandId, status: qty >= audited ? 'ALLOCATED' : 'PARTIAL' });
    }
    return { allocationId: results[0]?.allocationId, results, count: results.length };
  });

  // ── 4) 采纳供应商报价（写与 procurement/lines 同一 kind，避免两套账）──
  routes.set('POST purchase/adoptSupplierQuotation', async (input) => {
    const b = bodyOf(input);
    const lineId = need(str(b.lineId) ?? str(b.purchaseLineId), 'lineId');
    const supplier = need(str(b.supplier) ?? str(b.supplierId), 'supplier');
    const [orderNo, lineNo] = lineId.split('-');
    const hit = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and btrim(doc->>'cgdh')=$2 and (doc->>'cx')=$3 limit 1`,
      [currentTenantId(), orderNo ?? '', String(n(lineNo))]);
    if (!hit.rowCount) throw pageFail('LINE_NOT_FOUND', `采购行 ${lineId} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>('purchaseLineQuotation', lineId);
    if (existing && String(existing.doc.supplier) === supplier) {
      return { ...existing.doc, lineId, replayed: true };
    }
    const doc = {
      lineId, orderNo: orderNo ?? '', lineNo: n(lineNo), supplier,
      unitPrice: n(b.unitPrice, n(hit.rows[0].doc.cgxj)),
      currency: str(b.currency) ?? 'CNY',
      leadTimeDays: n(b.leadTimeDays),
      quotaId: str(b.quotationId) ?? '',
      adoptedAt: new Date().toISOString(), adoptedBy: currentTenantId(),
      version: String(Number(existing?.doc.version ?? 0) + 1),
      _legacyRef: { kind: 'legacy.full.cljhcgdnr', key: `${orderNo}#${String(hit.rows[0].doc.cx)}` },
    };
    await store.put('purchaseLineQuotation', lineId, doc);
    return { ...doc, lineId, replayed: false };
  });

  // ── 5) 采购单审核（作用于新采购单 kind，不改老单）─────────────
  routes.set('POST purchase/orders/review', async (input) => {
    const b = bodyOf(input);
    const orderNo = need(str(b.orderId) ?? str(b.orderNo), 'orderId');
    const decision = need(str(b.decision), 'decision');
    if (decision !== 'approve' && decision !== 'reject') {
      throw pageFail('INVALID_DECISION', 'decision 只能是 approve / reject', 400);
    }
    const comment = need(str(b.comment), 'comment');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>('purchaseOrder', orderNo);
    if (!cur) throw pageFail('NOT_FOUND', `采购订单 ${orderNo} 不存在（老单 cljhcgdml 只读，需先建新单）`, 404);
    const status = String(cur.doc.status ?? '');
    if (status !== 'submitted') {
      throw pageFail('INVALID_TRANSITION', `采购单 ${orderNo} 当前 ${status}，只有 submitted 可审核`, 409);
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const to = decision === 'approve' ? 'approved' : 'draft';
    const up = await store.patch<Record<string, unknown>>('purchaseOrder', orderNo, String(cur.doc.version ?? 1), (d) => ({
      ...d, status: to, version: next,
      _history: [...((d._history as unknown[]) ?? []), {
        at: new Date().toISOString(), action: `review:${decision}`,
        by: str(b.reviewer) ?? currentTenantId(), comment,
      }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return {
      reviewId: `${orderNo}:${Date.now()}`, orderId: orderNo, decision,
      status: to, submittedAt: new Date().toISOString(),
    };
  });

  // ── 6) 采购调价（老库无调价表，全新建）──────────────────────
  routes.set('GET purchase/revision', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const where: string[] = ['tenant_id=$1', 'kind=$2'];
    const args: unknown[] = [tenantId, KIND_PRICE_REVISION];
    for (const [f, v] of [['status', str(query?.status)], ['purchaseOrderNo', str(query?.orderNo)]] as const) {
      if (v === undefined) continue;
      args.push(v);
      where.push(`doc->>'${f}' = $${args.length}`);
    }
    const whereSql = where.join(' and ');
    const total = await pool.query<{ c: string }>(`select count(*)::text c from records_data where ${whereSql}`, args);
    const rows = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data where ${whereSql} order by updated_at desc
        limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, pageSize, (page - 1) * pageSize]);
    return {
      items: rows.rows.map((r) => ({ id: r.key, ...r.doc })),
      total: Number(total.rows[0]?.c ?? 0), page, pageSize,
      note: '现有数据没有采购调价表，本页数据全部来自本系统记录 purchasePriceRevision',
    };
  });

  routes.set('POST purchase/revision', async (input) => {
    const b = bodyOf(input);
    const orderNo = need(str(b.purchaseOrderNo), 'purchaseOrderNo');
    const lineNo = n(b.lineNo);
    const revisedPrice = n(b.revisedPrice);
    if (revisedPrice <= 0) throw pageFail('INVALID_PRICE', 'revisedPrice 必须 > 0', 400);
    const hit = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and btrim(doc->>'cgdh')=$2 ${lineNo ? "and (doc->>'cx')=$3" : ''} limit 1`,
      lineNo ? [currentTenantId(), orderNo.trim(), String(lineNo)] : [currentTenantId(), orderNo.trim()]);
    if (!hit.rowCount) throw pageFail('LINE_NOT_FOUND', `采购单 ${orderNo} 第 ${lineNo} 行不存在`, 404);
    const store = storeOf();
    const revId = `${orderNo}-${lineNo || 0}-${Date.now()}`;
    const originalPrice = n(hit.rows[0].doc.cgxj);
    const doc = {
      revisionId: revId,
      purchaseOrderNo: orderNo.trim(),
      lineNo,
      materialCode: String(hit.rows[0].doc.cldm ?? ''),
      supplierName: String(hit.rows[0].doc.khdm ?? ''),
      originalPrice,
      revisedPrice: round2(revisedPrice),
      changeRate: originalPrice > 0 ? Math.round(((revisedPrice - originalPrice) / originalPrice) * 10000) / 100 : null,
      currency: 'CNY',
      reason: need(str(b.reason), 'reason'),
      status: 'pending',
      createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.cljhcgdnr', key: `${orderNo}#${String(hit.rows[0].doc.cx)}` },
    };
    await store.insert(KIND_PRICE_REVISION, revId, doc);
    return { ...doc, id: revId };
  });

  // ── 7) 采购审批规则模拟（按真实金额分布给级别）───────────────
  routes.set('GET purchase-task-route', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const orderNo = str(query?.orderNo);
    // 采购任务路由 = 采购单 + 需求 + 报价三段进度
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdml'
        ${orderNo ? "and btrim(doc->>'cgdh')=$2" : ''}
        order by doc->>'cgdh' desc limit 50`,
      orderNo ? [tenantId, orderNo] : [tenantId]);
    const nos = rows.rows.map((r) => String(r.doc.cgdh ?? '').trim());
    const lines = nos.length ? await pool.query<{ cgdh: string; ordered: string; received: string; lines: string }>(
      `select btrim(doc->>'cgdh') cgdh,
              coalesce(sum(nullif(doc->>'cgsl','')::numeric),0)::text ordered,
              coalesce(sum(nullif(doc->>'shsl','')::numeric),0)::text received,
              count(*)::text lines
         from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
           and btrim(doc->>'cgdh') = any($2::text[]) group by 1`,
      [tenantId, nos]) : { rows: [] as Array<{ cgdh: string; ordered: string; received: string; lines: string }> };
    const lineMap = new Map(lines.rows.map((l) => [l.cgdh, l]));
    return {
      molds: [],
      tasks: rows.rows.map((r) => {
        const no = String(r.doc.cgdh ?? '').trim();
        const l = lineMap.get(no);
        const ordered = n(l?.ordered);
        const received = n(l?.received);
        const done = ordered > 0 && received >= ordered;
        return {
          taskId: no,
          moldId: '',
          kind: 'purchase',
          status: done ? 'DONE' : received > 0 ? 'IN_PROGRESS' : 'PLANNED',
          operator: String(r.doc.zdr ?? ''),
          createdAt: String(r.doc.zdrq ?? ''),
          dueAt: '',
          remark: `${l?.lines ?? 0} 行 · 收 ${received}/${ordered}`,
        };
      }),
    };
  });

  routes.set('POST purchase/rule/simulate', async (input) => {
    const b = bodyOf(input);
    const amount = n(b.amount);
    if (amount <= 0) throw pageFail('INVALID_AMOUNT', 'amount 必须 > 0', 400);
    const tenantId = currentTenantId();
    // 用真实采购单金额分位做阈值（不编造阈值）：P50 / P90
    const r = await pool.query<{ p50: string; p90: string; max: string; cnt: string }>(
      `select
         percentile_cont(0.5) within group (order by coalesce(nullif(doc->>'cgzje','')::numeric,0))::text p50,
         percentile_cont(0.9) within group (order by coalesce(nullif(doc->>'cgzje','')::numeric,0))::text p90,
         max(coalesce(nullif(doc->>'cgzje','')::numeric,0))::text max,
         count(*)::text cnt
       from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdml'`, [tenantId]);
    const p50 = Number(r.rows[0]?.p50 ?? 0);
    const p90 = Number(r.rows[0]?.p90 ?? 0);
    const level = amount >= p90 ? 'L3' : amount >= p50 ? 'L2' : 'L1';
    return {
      requestId: `sim-${Date.now()}`,
      input: b,
      results: [{
        ruleId: 'amount-tier', ruleName: '金额分级审批（阈值取真实采购单分位）',
        matched: true, approvalLevel: level,
        approvers: level === 'L3' ? ['部门主管', '采购总监', '财务总监']
          : level === 'L2' ? ['部门主管', '采购总监'] : ['部门主管'],
        reason: `金额 ${amount} vs 真实分位 P50=${round2(p50)} / P90=${round2(p90)}（样本 ${r.rows[0]?.cnt ?? 0} 单）`,
      }],
      finalApprovalLevel: level,
      simulatedAt: new Date().toISOString(),
      thresholds: { p50: round2(p50), p90: round2(p90) },
    };
  });

  return routes;
}
