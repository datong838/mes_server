/**
 * purchase-order.page.ts —— 采购订单（草稿 → 提交 → 审批）+ 行收货累计
 *
 * 语义来源：`edit_clcgdnr`（采购订单明细，2 表 cljhcgdml/cljhcgdnr）
 * 与 `edit_new_clrkd`（入库时回写 `cljhcgdnr.shsl`）。
 *
 * 从老过程读出的三条语义：
 *   1. **收货数是增量累加**：`update cljhcgdnr set shsl = isnull(shsl,0)+@passsl*case when @returnFlag=1 then -1 else 1 end`
 *      → 与发货的 sjfhsl 同构，退货靠符号翻转，不另开负数行。
 *   2. **价格类型 priceType 决定是否计入采购金额**：老主表汇总 `cgzje` 只算 priceType<>0，
 *      与订单 `dhsl` 汇总口径一致（`priceType=0` 是"参考价/不结算"行）。
 *   3. **采购单号在老库带尾空格**，匹配全靠 `ltrim(rtrim(...))`；新系统单据号是主键，不做空格容忍
 *      （导入时统一 trim，见 cloud/db/import/full-legacy）。
 *
 * 老系统**没有**的能力（新系统新增，显式标注）：
 *   - 采购单没有审批流转（`cgzt` 实测全为 '01'，从未变化）→ 新系统补 draft/submitted/approved 三态
 *   - 没有"超收"校验 → 新系统在入库时校验余量（allowOverReceive 可放开）
 *
 * 路由：
 *   POST /api/tnet/purchases/orders/draft        建采购订单草稿
 *   POST /api/tnet/purchases/orders/{}/submit    提交
 *   POST /api/tnet/purchases/orders/{}/approve   审批
 *   POST /api/tnet/purchases/orders/{}/close     关闭（未收完也可关）
 *   GET  /api/tnet/purchases/orders/{}           查订单
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface PurchaseRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const PURCHASE_ORDER_PAGES: PurchaseRouteDef[] = [
  { path: 'purchases/orders/draft', method: 'POST', kind: 'command' },
  { path: 'purchases/orders/{}/submit', method: 'POST', kind: 'command' },
  { path: 'purchases/orders/{}/approve', method: 'POST', kind: 'command' },
  { path: 'purchases/orders/{}/close', method: 'POST', kind: 'command' },
  { path: 'purchases/orders/{}', method: 'GET', kind: 'query' },
];

export const KIND_PURCHASE_ORDER = 'purchaseOrder';

export interface PurchaseLine {
  lineNo: number;
  itemCode: string;
  qty: number;
  uomQty?: number;
  /** 0 = 参考价行，不计入采购金额（对齐老 priceType 语义） */
  priceType: number;
  unitPrice: number;
  amount?: number;
  needOn?: string;
  purpose?: string;
  /** 累计收货（对应老 cljhcgdnr.shsl，增量回写） */
  receivedQty?: number;
  /** 累计退货（returnFlag 正向时记这里，不占余量） */
  returnedQty?: number;
}

export interface PurchaseOrderDoc {
  orderNo: string;
  supplierCode: string;
  orderedOn: string;
  requestedBy?: string;
  departmentCode?: string;
  remark?: string;
  status: 'draft' | 'submitted' | 'approved' | 'closed';
  version: string;
  lines: PurchaseLine[];
  totalQty?: number;
  totalAmount?: number;
  _history: Array<Record<string, unknown>>;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function bodyOf(input: unknown): Record<string, unknown> {
  const i = input as { body?: unknown };
  return (i?.body ?? {}) as Record<string, unknown>;
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

function num(v: unknown, def = 0): number {
  if (v === null || v === undefined || v === '') return def;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw pageFail('INVALID_NUMBER', `不是合法数字：${String(v)}`, 400);
  return n;
}

/** 采购金额口径：只算 priceType<>0（老 cgzje 的汇总规则） */
export function purchaseTotals(lines: PurchaseLine[]): { totalQty: number; totalAmount: number } {
  let q = 0;
  let a = 0;
  for (const l of lines) {
    const lineAmount = l.amount ?? l.qty * l.unitPrice;
    if (l.priceType !== 0) {
      q += l.qty;
      a += lineAmount;
    }
  }
  return { totalQty: q, totalAmount: Math.round(a * 100) / 100 };
}

export function createPurchaseOrderHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  routes.set('POST purchases/orders/draft', async (input) => {
    const b = bodyOf(input);
    const orderNo = need(str(b.orderNo), 'orderNo');
    const supplierCode = need(str(b.supplierCode), 'supplierCode');
    const orderedOn = need(str(b.orderedOn), 'orderedOn');
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '采购订单至少一行', 400);

    const lines: PurchaseLine[] = rawLines.map((r, idx) => {
      const itemCode = need(str(r.itemCode), `lines[${idx}].itemCode`);
      const qty = num(r.qty);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${idx}].qty 必须大于 0`, 400);
      const unitPrice = num(r.unitPrice);
      const priceType = num(r.priceType, 1);
      return {
        lineNo: idx + 1,
        itemCode,
        qty,
        uomQty: r.uomQty === undefined ? undefined : num(r.uomQty),
        priceType,
        unitPrice,
        amount: Math.round(qty * unitPrice * 100) / 100,
        needOn: str(r.needOn),
        purpose: str(r.purpose),
        receivedQty: 0,
        returnedQty: 0,
      };
    });

    const store = storeOf();
    if (await store.has(KIND_PURCHASE_ORDER, orderNo)) {
      throw pageFail('ALREADY_EXISTS', `采购订单 ${orderNo} 已存在`, 409);
    }
    const t = purchaseTotals(lines);
    const doc: PurchaseOrderDoc = {
      orderNo, supplierCode, orderedOn,
      requestedBy: str(b.requestedBy) || currentTenantId(),
      departmentCode: str(b.departmentCode),
      remark: str(b.remark),
      status: 'draft', version: '1', lines, ...t,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_PURCHASE_ORDER, orderNo, doc);
    return { orderNo, status: 'draft', version: v, lineCount: lines.length, ...t };
  });

  routes.set('POST purchases/orders/{}/submit', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const store = storeOf();
    const cur = await store.get<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo);
    if (!cur) throw pageFail('NOT_FOUND', `采购订单 ${orderNo} 不存在`, 404);
    if (cur.doc.status !== 'draft') {
      throw pageFail('INVALID_TRANSITION', `当前 ${cur.doc.status}，不能提交`, 409);
    }
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo, cur.doc.version, (d) => ({
      ...d, status: 'submitted', version: next,
      _history: [...d._history, { at: new Date().toISOString(), action: 'submit', by: currentTenantId(), from: 'draft', to: 'submitted' }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { orderNo, status: 'submitted', version: Number(next) };
  });

  routes.set('POST purchases/orders/{}/approve', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const store = storeOf();
    const cur = await store.get<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo);
    if (!cur) throw pageFail('NOT_FOUND', `采购订单 ${orderNo} 不存在`, 404);
    if (cur.doc.status !== 'submitted') {
      throw pageFail('INVALID_TRANSITION', `当前 ${cur.doc.status}，不能审批`, 409);
    }
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo, cur.doc.version, (d) => ({
      ...d, status: 'approved', version: next,
      _history: [...d._history, { at: new Date().toISOString(), action: 'approve', by: currentTenantId(), from: 'submitted', to: 'approved' }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { orderNo, status: 'approved', version: Number(next) };
  });

  routes.set('POST purchases/orders/{}/close', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const store = storeOf();
    const cur = await store.get<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo);
    if (!cur) throw pageFail('NOT_FOUND', `采购订单 ${orderNo} 不存在`, 404);
    if (cur.doc.status === 'closed') {
      throw pageFail('INVALID_TRANSITION', '已关闭', 409);
    }
    const next = String(Number(cur.doc.version) + 1);
    const open = cur.doc.lines.filter((l) => (l.receivedQty ?? 0) < l.qty);
    const up = await store.patch<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo, cur.doc.version, (d) => ({
      ...d, status: 'closed', version: next,
      _history: [...d._history, {
        at: new Date().toISOString(), action: 'close', by: currentTenantId(),
        note: open.length ? `未收完强制关闭，剩 ${open.length} 行` : '全部收完关闭',
      }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { orderNo, status: 'closed', version: Number(next), openLines: open.length };
  });

  routes.set('GET purchases/orders/{}', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const store = storeOf();
    const cur = await store.get<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo);
    if (!cur) throw pageFail('NOT_FOUND', `采购订单 ${orderNo} 不存在`, 404);
    return { item: cur.doc };
  });

  return routes;
}

/**
 * 入库取消时**反向回退**采购行数量：这次收货从未发生，所以要减回去，
 * 而不是像退货单那样记 returnedQty（退货是"真收过又退了"，取消是"没发生过"）。
 */
export async function reversePurchaseQty(
  pool: Pool, orderNo: string, poLineNo: number, qty: number, wasReturn: boolean,
): Promise<{ lineNo: number; receivedQty: number; returnedQty: number }> {
  const store = createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });
  const cur = await store.get<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo);
  if (!cur) throw pageFail('PO_NOT_FOUND', `采购订单 ${orderNo} 不存在`, 404);
  const target = cur.doc.lines.find((l) => l.lineNo === poLineNo);
  if (!target) throw pageFail('PO_LINE_NOT_FOUND', `采购订单 ${orderNo} 无第 ${poLineNo} 行`, 404);
  const field = wasReturn ? 'returnedQty' : 'receivedQty';
  const before = (wasReturn ? target.returnedQty : target.receivedQty) ?? 0;
  if (before < qty) {
    throw pageFail('REVERT_UNDERFLOW',
      `行 ${poLineNo} ${field} 只有 ${before}，无法回退 ${qty}`, 409);
  }
  const nextVersion = String(Number(cur.doc.version) + 1);
  const up = await store.patch<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo, cur.doc.version, (d) => ({
    ...d,
    lines: d.lines.map((l) => (l.lineNo === poLineNo
      ? (wasReturn ? { ...l, returnedQty: (l.returnedQty ?? 0) - qty } : { ...l, receivedQty: (l.receivedQty ?? 0) - qty })
      : l)),
    version: nextVersion,
    _history: [...d._history, {
      at: new Date().toISOString(), action: wasReturn ? 'revertReceiveReturn' : 'revertReceive',
      by: currentTenantId(), lineNo: poLineNo, qty,
    }],
  }));
  if (!up) throw pageFail('VERSION_CONFLICT', '采购订单并发修改，请重试', 409);
  const after = up.lines.find((l) => l.lineNo === poLineNo)!;
  return { lineNo: poLineNo, receivedQty: after.receivedQty ?? 0, returnedQty: after.returnedQty ?? 0 };
}

/**
 * 入库确认时回写采购行收货数（增量语义，对应老 `shsl = isnull(shsl,0) + qty*sign`）。
 * 返回回写后的行快照；订单不存在时抛错，避免"收了货却不知道收的哪张单"。
 */
export async function bumpPurchaseReceived(
  pool: Pool,
  orderNo: string,
  poLineNo: number,
  qty: number,
  isReturn: boolean,
): Promise<{ lineNo: number; receivedQty: number; returnedQty: number; orderedQty: number }> {
  const store = createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });
  const cur = await store.get<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo);
  if (!cur) throw pageFail('PO_NOT_FOUND', `采购订单 ${orderNo} 不存在`, 404);
  if (cur.doc.status !== 'approved' && cur.doc.status !== 'closed') {
    throw pageFail('PO_NOT_APPROVED', `采购订单 ${orderNo} 当前 ${cur.doc.status}，不允许收货`, 409);
  }
  const target = cur.doc.lines.find((l) => l.lineNo === poLineNo);
  if (!target) throw pageFail('PO_LINE_NOT_FOUND', `采购订单 ${orderNo} 无第 ${poLineNo} 行`, 404);
  if (isReturn) {
    const after = (target.returnedQty ?? 0) + qty;
    if (after > (target.receivedQty ?? 0)) {
      throw pageFail('OVER_RETURN', `行 ${poLineNo} 退货超出已收：已收 ${target.receivedQty ?? 0}，本次退 ${qty}`, 409);
    }
  } else {
    const after = (target.receivedQty ?? 0) + qty;
    if (after > target.qty) {
      throw pageFail('OVER_RECEIVE', `行 ${poLineNo} 超收：订单 ${target.qty}，已收 ${target.receivedQty ?? 0}，本次 ${qty}`, 409);
    }
  }
  const nextVersion = String(Number(cur.doc.version) + 1);
  const up = await store.patch<PurchaseOrderDoc>(KIND_PURCHASE_ORDER, orderNo, cur.doc.version, (d) => {
    const lines = d.lines.map((l) => {
      if (l.lineNo !== poLineNo) return l;
      return isReturn
        ? { ...l, returnedQty: (l.returnedQty ?? 0) + qty }
        : { ...l, receivedQty: (l.receivedQty ?? 0) + qty };
    });
    return {
      ...d, lines, version: nextVersion,
      _history: [...d._history, {
        at: new Date().toISOString(),
        action: isReturn ? 'receiveReturn' : 'receive',
        by: currentTenantId(), lineNo: poLineNo, qty,
      }],
    };
  });
  if (!up) throw pageFail('VERSION_CONFLICT', '采购订单并发修改，请重试', 409);
  const after = up.lines.find((l) => l.lineNo === poLineNo)!;
  return {
    lineNo: poLineNo,
    receivedQty: after.receivedQty ?? 0,
    returnedQty: after.returnedQty ?? 0,
    orderedQty: after.qty,
  };
}
