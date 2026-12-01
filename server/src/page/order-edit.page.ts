/**
 * order-edit.page.ts —— 订单域补子动作：排产关系（khddcpzpgxb 67,379 行）+ 改单 / 行级增删
 *
 * 补齐第 2 步里"部分覆盖"的 4 条动作：
 *   edit_khddml          改单头（原来只有建草稿+三态，没有改）
 *   edit_khddnr          行级增删改（原来行只能随草稿一次性建）
 *   edit_khddcpzpgx      订单-产品-工序排产关系（原来完全没做，67,379 行）
 *   edit_SchedulDetails  排产明细（老表 0 行，见下）
 *
 * ## 一个必须先说清的前提：老订单只读
 *
 * `legacy.full.khddml/khddnr` 是历史快照，**不可改**。要改老单必须先 `POST orders/import`
 * 把老单（单头+行+排产关系）装进新实体的草稿，再在草稿上改。这样：
 *   · 老快照永远对得上老系统
 *   · 改单痕迹全在 `_history` 里（老 `edit_khddml` 直接 UPDATE，czrz 也只记"产品数据"级别，查不到改了哪一单）
 *
 * ## 排产关系为什么单独一层
 *
 * `khddcpzpgxb` 是 (订单号, 产品代码, 工序) 三维表，67,379 行 = 一个订单拆成 N 个产品 × M 道工序。
 * 实测：`iState` **67,379 行全 null**、`ylsl`/`ylzl`（余量）非零 0 行、`orderSchedulDetails` **0 行** →
 * 老系统"排产"这条链只写了产品工序关系，排产明细从未跑过（第 2 步已判死 `edit_SchedulDetails`）。
 * 所以本模块：关系表**读真实数据**，排产明细**不实现**（做了也是空壳），只给"关系可维护"。
 *
 * 路由：
 *   GET    orders/legacy/{orderNo}/relations   老订单的排产关系（真实 67,379 行）
 *   GET    orders/{orderNo}/relations          新订单自己的排产关系（kind orderProductRelation）
 *   POST   orders/{orderNo}/relations          建一条关系（工序级）
 *   POST   orders/import                       老单 → 可编辑草稿（含行与关系快照）
 *   PATCH  orders/{orderNo}/header             改单头
 *   POST   orders/{orderNo}/lines              加行
 *   PATCH  orders/{orderNo}/lines/{lineNo}     改行
 *   DELETE orders/{orderNo}/lines/{lineNo}     删行（软删 voided）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { KIND_ORDER } from './legacy-write.page.js';

export interface OrderEditRouteDef {
  path: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  kind: 'command' | 'query';
}

export const ORDER_EDIT_PAGES: OrderEditRouteDef[] = [
  { path: 'orders/legacy/{}/relations', method: 'GET', kind: 'query' },
  { path: 'orders/{}/relations', method: 'GET', kind: 'query' },
  { path: 'orders/{}/relations', method: 'POST', kind: 'command' },
  { path: 'orders/import', method: 'POST', kind: 'command' },
  { path: 'orders/{}/header', method: 'PATCH', kind: 'command' },
  { path: 'orders/{}/lines', method: 'POST', kind: 'command' },
  { path: 'orders/{}/lines/{}', method: 'PATCH', kind: 'command' },
  { path: 'orders/{}/lines/{}', method: 'DELETE', kind: 'command' },
];

export const KIND_ORDER_RELATION = 'orderProductRelation';

interface OrderLine {
  lineNo: number;
  itemCode: string;
  qty: number;
  uom: string;
  unitPrice: number;
  priceType: number;
  voided?: boolean;
  [k: string]: unknown;
}

interface OrderDocLike {
  orderNo: string;
  customerCode: string;
  orderedOn: string;
  dueOn?: string;
  lines: OrderLine[];
  status: 'draft' | 'submitted' | 'approved' | 'closed';
  version: string;
  totalQty?: number;
  totalAmount?: number;
  _legacyRef?: { kind: string; key: string };
  _history?: Array<Record<string, unknown>>;
  [k: string]: unknown;
}

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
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

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

/** 汇总口径与 legacy-write 保持一致：只算 priceType<>0，行级改动后必须重算。 */
function recompute(lines: OrderLine[]): { totalQty: number; totalAmount: number } {
  let q = 0;
  let a = 0;
  for (const l of lines) {
    if (l.voided) continue;
    if (l.priceType === 0) continue;
    q += l.qty;
    a += l.qty * l.unitPrice;
  }
  return { totalQty: round2(q), totalAmount: round2(a) };
}

export function createOrderEditHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  const loadOrder = async (orderNo: string): Promise<{ doc: OrderDocLike; version: string }> => {
    const store = storeOf();
    const cur = await store.get<OrderDocLike>(KIND_ORDER, orderNo);
    if (!cur) {
      throw pageFail('NOT_FOUND',
        `订单草稿 ${orderNo} 不存在（老单在 legacy 只读，请先 POST orders/import 导入）`, 404);
    }
    return { doc: cur.doc, version: String(cur.doc.version ?? 1) };
  };

  const patchOrder = async (
    orderNo: string,
    version: string,
    apply: (d: OrderDocLike) => OrderDocLike,
    action: string,
    detail: Record<string, unknown>,
  ): Promise<OrderDocLike> => {
    const store = storeOf();
    const nextVersion = String(Number(version) + 1);
    const up = await store.patch<OrderDocLike>(KIND_ORDER, orderNo, version, (d) => {
      const next = apply(d);
      return {
        ...next,
        version: nextVersion,
        _history: [...(next._history ?? []), { at: new Date().toISOString(), action, by: currentTenantId(), ...detail }],
      };
    });
    if (!up) throw pageFail('VERSION_CONFLICT', '订单并发修改，请重试', 409);
    return up;
  };

  // ── 1) 老订单的排产关系（真实 67,379 行，按订单号取）──────────
  routes.set('GET orders/legacy/{}/relations', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(2000, num(query?.pageSize, 500));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'khddcpzpgxb',
      filters: [{ field: 'wfddbh', value: orderNo.trim() }],
      allowedFields: ['wfddbh', 'cpdm', 'gydm', 'ddhc'] as const,
      orderBy: { field: 'gyOrder' },
      page, pageSize,
    });
    // 工序名从 pubgyxx（91 行）取，避免前端再查一次字典
    const gydms = [...new Set(r.items.map((x) => String(x.gydm ?? '')).filter(Boolean))];
    const gyMap = new Map<string, string>();
    if (gydms.length) {
      const g = await pool.query<{ doc: { gydm?: string; gymc?: string } }>(
        `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubgyxx' and doc->>'gydm' = any($2::text[])`,
        [currentTenantId(), gydms]);
      for (const row of g.rows) gyMap.set(String(row.doc.gydm ?? ''), String(row.doc.gymc ?? ''));
    }
    const items = r.items.map((x) => ({
      orderNo: String(x.wfddbh ?? ''),
      productCode: String(x.cpdm ?? ''),
      processCode: String(x.gydm ?? ''),
      processName: gyMap.get(String(x.gydm ?? '')) ?? '',
      lineNo: n(x.ddhc),
      processOrder: n(x.gyOrder),
      processLevel: n(x.gyLevel),
      stepOrder: n(x.stepOrder),
      plannedPurchaseQty: n(x.jhcgsl),
      plannedPurchaseWeight: n(x.jhcgzl),
      doneQty: n(x.ywgsl),
      doneWeight: n(x.ywgzl),
      remainQty: n(x.ylsl),
      remainWeight: n(x.ylzl),
      pmQty: n(x.nowPmQuan),
      pmWeight: n(x.nowPmWeight),
      standardLength: n(x.standardLen),
      materialFlag: x.materialFlag ?? null,
      stateRaw: x.iState ?? null,
      suspendFlag: x.suspendFlag ?? null,
      finishedAt: x.finishDate ?? null,
    }));
    const products = [...new Set(items.map((x) => x.productCode).filter(Boolean))];
    return {
      orderNo,
      items, total: r.total, page, pageSize,
      productCount: products.length,
      processCount: gydms.length,
      note: 'iState 实测 67,379 行全 null、remainQty 非零 0 行；排产明细表 orderSchedulDetails 0 行（老链未跑）',
    };
  });

  // ── 2) 新订单的排产关系（自建，可维护）──────────────────────
  routes.set('GET orders/{}/relations', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const store = storeOf();
    const all = await store.list<Record<string, unknown>>(KIND_ORDER_RELATION, { limit: 20000 });
    const items = all
      .filter((x) => String((x.doc as { orderNo?: string }).orderNo ?? '') === orderNo)
      .map((x) => ({ id: x.key, ...x.doc }))
      .sort((a, b) => n((a as { processOrder?: unknown }).processOrder) - n((b as { processOrder?: unknown }).processOrder));
    return { orderNo, items, total: items.length };
  });

  routes.set('POST orders/{}/relations', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const b = bodyOf(input);
    const productCode = need(str(b.productCode), 'productCode');
    const processCode = need(str(b.processCode), 'processCode');
    // 工序必须真实存在于 pubgyxx（91 行），否则关系挂在一道不存在的工序上
    const g = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.pubgyxx' and doc->>'gydm'=$2`, [currentTenantId(), processCode]);
    if (Number(g.rows[0]?.c ?? 0) === 0) throw pageFail('PROCESS_NOT_FOUND', `工序 ${processCode} 不在 pubgyxx`, 404);
    const key = `${orderNo}:${productCode}:${processCode}`;
    const store = storeOf();
    if (await store.has(KIND_ORDER_RELATION, key)) {
      throw pageFail('ALREADY_EXISTS', `关系 ${key} 已存在`, 409);
    }
    const doc = {
      orderNo, productCode, processCode,
      processOrder: n(b.processOrder, 1),
      plannedQty: n(b.plannedQty),
      plannedWeight: n(b.plannedWeight),
      standardLength: n(b.standardLength),
      createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_ORDER_RELATION, key, doc);
    return { id: key, ...doc };
  });

  // ── 3) 老单导入成可编辑草稿 ────────────────────────────────
  routes.set('POST orders/import', async (input) => {
    const b = bodyOf(input);
    const legacyOrderNo = need(str(b.legacyOrderNo), 'legacyOrderNo');
    const targetNo = str(b.orderNo) ?? legacyOrderNo;
    const h = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddml'
          and (btrim(doc->>'wfddbh')=$2 or btrim(doc->>'khddbh')=$2) limit 1`,
      [currentTenantId(), legacyOrderNo.trim()]);
    if (!h.rowCount) throw pageFail('LEGACY_ORDER_NOT_FOUND', `老订单 ${legacyOrderNo} 不存在`, 404);
    const head = h.rows[0].doc;
    const wfddbh = String(head.wfddbh ?? '').trim();
    const linesR = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddnr' and btrim(doc->>'wfddbh')=$2
        order by (doc->>'cx')::int nulls last`, [currentTenantId(), wfddbh]);
    if (!linesR.rowCount) throw pageFail('EMPTY_LINES', `老订单 ${wfddbh} 没有明细行`, 404);

    const store = storeOf();
    if (await store.has(KIND_ORDER, targetNo)) {
      throw pageFail('ALREADY_EXISTS', `订单草稿 ${targetNo} 已存在`, 409);
    }
    const lines: OrderLine[] = linesR.rows.map((r, i) => ({
      lineNo: n(r.doc.cx, i + 1),
      // 实测 khddnr.cldm 全空、pmno 57%、khcpdm 95% → 产品编码优先 khcpdm
      itemCode: String(r.doc.khcpdm ?? r.doc.pmno ?? ''),
      qty: n(r.doc.dhsl),
      uom: 'kg',
      unitPrice: 0, // 老 khddnr 无单价列（价格在 sailprice 报价体系里），导入时置 0 由人补
      priceType: n(r.doc.priceType, 1),
      plannedShipQty: n(r.doc.jhfhsl),
      shippedQty: n(r.doc.sjfhsl),
      finishedQty: n(r.doc.finishsl),
      legacyLineNo: n(r.doc.cx),
      color: String(r.doc.iColor ?? ''),
    }));
    const t = recompute(lines);
    const doc: OrderDocLike = {
      orderNo: targetNo,
      customerCode: String(head.khdm ?? ''),
      orderedOn: String(head.dhsj ?? '').slice(0, 10),
      dueOn: String(head.jhsj ?? '').slice(0, 10),
      lines,
      status: 'draft',
      version: '1',
      ...t,
      _legacyRef: { kind: 'legacy.full.khddml', key: h.rows[0].key },
      _history: [{
        at: new Date().toISOString(), action: 'importLegacy', by: currentTenantId(),
        legacyOrderNo: wfddbh, lineCount: lines.length,
      }],
    };
    await store.insert(KIND_ORDER, targetNo, doc);
    // 顺手把排产关系快照进新 kind（老关系 67,379 行里这张单的那部分）
    const rel = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.khddcpzpgxb' and btrim(doc->>'wfddbh')=$2`,
      [currentTenantId(), wfddbh]);
    let relAdded = 0;
    for (const row of rel.rows) {
      const cpdm = String(row.doc.cpdm ?? '');
      const gydm = String(row.doc.gydm ?? '');
      if (!cpdm || !gydm) continue;
      const key = `${targetNo}:${cpdm}:${gydm}`;
      if (await store.has(KIND_ORDER_RELATION, key)) continue;
      await store.insert(KIND_ORDER_RELATION, key, {
        orderNo: targetNo, productCode: cpdm, processCode: gydm,
        processOrder: n(row.doc.gyOrder, 1),
        plannedQty: n(row.doc.jhcgsl), plannedWeight: n(row.doc.jhcgzl),
        standardLength: n(row.doc.standardLen),
        source: 'legacy.full.khddcpzpgxb',
        createdAt: new Date().toISOString(), createdBy: currentTenantId(), version: '1',
      });
      relAdded += 1;
    }
    return {
      orderNo: targetNo, status: 'draft', version: 1,
      lineCount: lines.length, relationCount: relAdded, ...t,
      _legacyRef: doc._legacyRef,
    };
  });

  // ── 4) 改单头 ──────────────────────────────────────────────
  routes.set('PATCH orders/{}/header', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const b = bodyOf(input);
    const { doc, version } = await loadOrder(orderNo);
    if (doc.status !== 'draft') {
      throw pageFail('INVALID_STATE', `订单 ${orderNo} 当前 ${doc.status}，只有 draft 可改`, 409);
    }
    const patch: Record<string, unknown> = {};
    for (const f of ['customerCode', 'orderedOn', 'dueOn', 'remark']) {
      if (b[f] !== undefined && String(b[f] ?? '') !== String(doc[f] ?? '')) patch[f] = b[f];
    }
    // 客户变更要校验存在（客户 572 行）
    if (patch.customerCode !== undefined) {
      const c = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data
          where tenant_id=$1 and kind='legacy.full.pubkhxx' and doc->>'khdm'=$2`,
        [currentTenantId(), String(patch.customerCode)]);
      const ov = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data
          where tenant_id=$1 and kind='masterOverlay' and doc->>'type'='customer' and doc->>'code'=$2
            and doc->>'action'<>'retire'`, [currentTenantId(), String(patch.customerCode)]);
      if (Number(c.rows[0]?.c ?? 0) === 0 && Number(ov.rows[0]?.c ?? 0) === 0) {
        throw pageFail('CUSTOMER_NOT_FOUND', `客户 ${String(patch.customerCode)} 不存在`, 404);
      }
    }
    if (Object.keys(patch).length === 0) {
      return { orderNo, changed: 0, status: doc.status, note: '无字段变化' };
    }
    const up = await patchOrder(orderNo, version, (d) => ({ ...d, ...patch }), 'editHeader', { patch });
    return { orderNo, changed: Object.keys(patch).length, version: Number(up.version), item: up };
  });

  // ── 5) 行级：加 / 改 / 删 ──────────────────────────────────
  routes.set('POST orders/{}/lines', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const b = bodyOf(input);
    const { doc, version } = await loadOrder(orderNo);
    if (doc.status !== 'draft') {
      throw pageFail('INVALID_STATE', `订单 ${orderNo} 当前 ${doc.status}，只有 draft 可加行`, 409);
    }
    const itemCode = need(str(b.itemCode), 'itemCode');
    const qty = n(b.qty);
    if (qty <= 0) throw pageFail('INVALID_QTY', 'qty 必须 > 0', 400);
    // 行号稳定：取现有最大 +1，不重排（老系统 cx 级联重排要同步 4 张表，是已知缺陷）
    const maxNo = doc.lines.reduce((m, l) => Math.max(m, l.lineNo), 0);
    const line: OrderLine = {
      lineNo: maxNo + 1,
      itemCode,
      qty,
      uom: str(b.uom) ?? 'kg',
      unitPrice: n(b.unitPrice),
      priceType: n(b.priceType, 1),
      remark: str(b.remark) ?? '',
    };
    const lines = [...doc.lines, line];
    const up = await patchOrder(orderNo, version, (d) => ({ ...d, lines, ...recompute(lines) }), 'addLine', { lineNo: line.lineNo });
    return { orderNo, lineNo: line.lineNo, version: Number(up.version), ...recompute(lines) };
  });

  routes.set('PATCH orders/{}/lines/{}', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const lineNo = n(paramsOf(input)['1']);
    const b = bodyOf(input);
    const { doc, version } = await loadOrder(orderNo);
    if (doc.status !== 'draft') {
      throw pageFail('INVALID_STATE', `订单 ${orderNo} 当前 ${doc.status}，只有 draft 可改行`, 409);
    }
    if (!doc.lines.some((l) => l.lineNo === lineNo)) {
      throw pageFail('LINE_NOT_FOUND', `订单 ${orderNo} 无第 ${lineNo} 行`, 404);
    }
    const patch: Record<string, unknown> = {};
    for (const f of ['itemCode', 'qty', 'uom', 'unitPrice', 'priceType', 'remark']) {
      if (b[f] !== undefined) patch[f] = b[f];
    }
    if (patch.qty !== undefined && n(patch.qty) <= 0) throw pageFail('INVALID_QTY', 'qty 必须 > 0', 400);
    if (Object.keys(patch).length === 0) return { orderNo, lineNo, changed: 0 };
    const lines = doc.lines.map((l) => (l.lineNo === lineNo ? { ...l, ...patch } as OrderLine : l));
    const up = await patchOrder(orderNo, version, (d) => ({ ...d, lines, ...recompute(lines) }), 'editLine', { lineNo, patch });
    return { orderNo, lineNo, changed: Object.keys(patch).length, version: Number(up.version), ...recompute(lines), item: up };
  });

  routes.set('DELETE orders/{}/lines/{}', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const lineNo = n(paramsOf(input)['1']);
    const { doc, version } = await loadOrder(orderNo);
    if (doc.status !== 'draft') {
      throw pageFail('INVALID_STATE', `订单 ${orderNo} 当前 ${doc.status}，只有 draft 可删行`, 409);
    }
    const target = doc.lines.find((l) => l.lineNo === lineNo);
    if (!target) throw pageFail('LINE_NOT_FOUND', `订单 ${orderNo} 无第 ${lineNo} 行`, 404);
    // 软删：不物理移除。老系统删行会重排 cx，历史单据引用行号就错位；这里保留行号只打 voided
    const lines = doc.lines.map((l) => (l.lineNo === lineNo ? { ...l, voided: true } as OrderLine : l));
    const activeCount = lines.filter((l) => !l.voided).length;
    if (activeCount === 0) throw pageFail('EMPTY_LINES', '删完就一行不剩了；要整单作废请用订单状态机', 409);
    const up = await patchOrder(orderNo, version, (d) => ({ ...d, lines, ...recompute(lines) }), 'voidLine', { lineNo });
    return { orderNo, lineNo, voided: true, version: Number(up.version), ...recompute(lines) };
  });

  return routes;
}
