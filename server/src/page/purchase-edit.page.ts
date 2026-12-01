/**
 * purchase-edit.page.ts —— 采购订单补子动作：改单头 / 行级增删改（edit_clcgdml、edit_clcgdnr）
 *
 * 原来 `purchase-order.page.ts` 只做「建草稿 → 提交 → 审批 → 关闭」，缺改单与行级维护，
 * 导致一张采购单建完就再也改不了（老系统 edit_clcgdml 是直接 UPDATE 单头 + 明细）。
 *
 * 三条与老系统不同、必须显式说明的规则：
 *   ① **已收货的行不能把订单量改到低于已收**：老 `edit_clcgdnr` 不校验（改小后 shsl > cgsl，
 *      收货进度条会算成 >100%）。这里拒绝，要改先退货。
 *   ② **删行是软删**（voided），不物理移除：老系统删行会重排 cx，历史入库单引用的行号就错位。
 *   ③ **汇总口径**：金额只算 `priceType<>0`（与 legacy-write / purchase-order 一致），
 *      行级任何改动都重算 totalQty/totalAmount。
 *
 * 路由：
 *   GET    purchases/legacy/{orderNo}/lines      老采购单的真实明细（cljhcgdnr，只读）
 *   PATCH  purchases/orders/{orderNo}/header     改单头（供应商/日期/备注）
 *   POST   purchases/orders/{orderNo}/lines      加行
 *   PATCH  purchases/orders/{orderNo}/lines/{lineNo}  改行
 *   DELETE purchases/orders/{orderNo}/lines/{lineNo}  删行（软删）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { KIND_PURCHASE_ORDER } from './purchase-order.page.js';
import type { PurchaseOrderDoc, PurchaseLine } from './purchase-order.page.js';

export interface PurchaseEditRouteDef {
  path: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  kind: 'command' | 'query';
}

export const PURCHASE_EDIT_PAGES: PurchaseEditRouteDef[] = [
  { path: 'purchases/legacy/{}/lines', method: 'GET', kind: 'query' },
  { path: 'purchases/orders/{}/header', method: 'PATCH', kind: 'command' },
  { path: 'purchases/orders/{}/lines', method: 'POST', kind: 'command' },
  { path: 'purchases/orders/{}/lines/{}', method: 'PATCH', kind: 'command' },
  { path: 'purchases/orders/{}/lines/{}', method: 'DELETE', kind: 'command' },
];

type EditableLine = PurchaseLine & { voided?: boolean };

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

function recompute(lines: EditableLine[]): { totalQty: number; totalAmount: number } {
  let q = 0;
  let a = 0;
  for (const l of lines) {
    if (l.voided) continue;
    if (l.priceType === 0) continue;
    q += l.qty;
    a += l.amount ?? l.qty * l.unitPrice;
  }
  return { totalQty: round2(q), totalAmount: round2(a) };
}

export function createPurchaseEditHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  const load = async (orderNo: string): Promise<{ doc: PurchaseOrderDoc & { lines: EditableLine[] }; version: string }> => {
    const store = storeOf();
    const cur = await store.get<PurchaseOrderDoc & { lines: EditableLine[] }>(KIND_PURCHASE_ORDER, orderNo);
    if (!cur) {
      throw pageFail('NOT_FOUND',
        `采购订单 ${orderNo} 不存在（老单 cljhcgdml 只读；请先 purchases/orders/draft 新建）`, 404);
    }
    return { doc: cur.doc, version: String(cur.doc.version ?? 1) };
  };

  const patchPo = async (
    orderNo: string, version: string, apply: (d: PurchaseOrderDoc & { lines: EditableLine[] }) =>
      PurchaseOrderDoc & { lines: EditableLine[] },
    action: string, detail: Record<string, unknown>,
  ) => {
    const store = storeOf();
    const nextVersion = String(Number(version) + 1);
    const up = await store.patch<PurchaseOrderDoc & { lines: EditableLine[] }>(
      KIND_PURCHASE_ORDER, orderNo, version, (d) => ({
        ...apply(d),
        version: nextVersion,
        _history: [...(d._history ?? []), { at: new Date().toISOString(), action, by: currentTenantId(), ...detail }],
      }));
    if (!up) throw pageFail('VERSION_CONFLICT', '采购订单并发修改，请重试', 409);
    return up;
  };

  // ── 老采购单真实明细（只读，用于"这张老单当初买了什么"）────────
  routes.set('GET purchases/legacy/{}/lines', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const { query } = asPageInput(input);
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'cljhcgdnr',
      filters: [{ field: 'cgdh', value: orderNo.trim() }],
      allowedFields: ['cgdh', 'cldm', 'khdm'] as const,
      orderBy: { field: 'cx' },
      page: Math.max(1, num(query?.page, 1)),
      pageSize: Math.min(2000, num(query?.pageSize, 200)),
    });
    const items = r.items.map((l) => ({
      orderNo: String(l.cgdh ?? ''),
      lineNo: n(l.cx),
      materialCode: String(l.cldm ?? ''),
      spec: String(l.wlgg ?? ''),
      orderQty: n(l.cgsl),
      receivedQty: n(l.shsl),
      unitPrice: n(l.cgxj),
      unit: String(l.jldw ?? ''),
      supplierCode: String(l.khdm ?? ''),
      needOn: String(l.cgqx ?? ''),
      priceType: n(l.priceType, 1),
      materialFlag: l.materialFlag ?? null,
    }));
    return { orderNo, items, total: r.total, source: 'legacy.full.cljhcgdnr' };
  });

  // ── 改单头 ─────────────────────────────────────────────────
  routes.set('PATCH purchases/orders/{}/header', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const b = bodyOf(input);
    const { doc, version } = await load(orderNo);
    // 已审批的单改供应商会让"跟谁买"与审批记录不符 → 只允许 draft/submitted
    if (doc.status === 'closed') {
      throw pageFail('INVALID_STATE', `采购单 ${orderNo} 已关闭，不能改`, 409);
    }
    const patch: Record<string, unknown> = {};
    const HEAD_FIELDS = ['supplierCode', 'orderedOn', 'remark', 'requestedBy', 'departmentCode'] as const;
    for (const f of HEAD_FIELDS) {
      if (b[f] === undefined) continue;
      const cur = (doc as unknown as Record<string, unknown>)[f];
      if (String(b[f] ?? '') !== String(cur ?? '')) patch[f] = b[f];
    }
    if (patch.supplierCode !== undefined && doc.status === 'approved') {
      throw pageFail('APPROVED_LOCKED', '已审批的采购单不能换供应商（要先驳回重审）', 409);
    }
    if (Object.keys(patch).length === 0) return { orderNo, changed: 0, note: '无字段变化' };
    const up = await patchPo(orderNo, version, (d) => ({ ...d, ...patch }), 'editHeader', { patch });
    return { orderNo, changed: Object.keys(patch).length, version: Number(up.version), item: up };
  });

  // ── 加行 ───────────────────────────────────────────────────
  routes.set('POST purchases/orders/{}/lines', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const b = bodyOf(input);
    const { doc, version } = await load(orderNo);
    if (doc.status === 'closed') throw pageFail('INVALID_STATE', `采购单 ${orderNo} 已关闭，不能加行`, 409);
    const itemCode = need(str(b.itemCode), 'itemCode');
    const qty = n(b.qty);
    if (qty <= 0) throw pageFail('INVALID_QTY', 'qty 必须 > 0', 400);
    const unitPrice = n(b.unitPrice);
    const maxNo = doc.lines.reduce((m, l) => Math.max(m, l.lineNo), 0);
    const line: EditableLine = {
      lineNo: maxNo + 1,
      itemCode,
      qty,
      uomQty: b.uomQty === undefined ? undefined : n(b.uomQty),
      priceType: n(b.priceType, 1),
      unitPrice,
      amount: round2(qty * unitPrice),
      needOn: str(b.needOn),
      purpose: str(b.purpose),
      receivedQty: 0,
      returnedQty: 0,
    };
    const lines = [...doc.lines, line];
    const up = await patchPo(orderNo, version, (d) => ({ ...d, lines, ...recompute(lines) }), 'addLine', { lineNo: line.lineNo });
    return { orderNo, lineNo: line.lineNo, version: Number(up.version), ...recompute(lines) };
  });

  // ── 改行 ───────────────────────────────────────────────────
  routes.set('PATCH purchases/orders/{}/lines/{}', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const lineNo = n(paramsOf(input)['1']);
    const b = bodyOf(input);
    const { doc, version } = await load(orderNo);
    if (doc.status === 'closed') throw pageFail('INVALID_STATE', `采购单 ${orderNo} 已关闭，不能改行`, 409);
    const target = doc.lines.find((l) => l.lineNo === lineNo);
    if (!target) throw pageFail('LINE_NOT_FOUND', `采购单 ${orderNo} 无第 ${lineNo} 行`, 404);

    const patch: Record<string, unknown> = {};
    for (const f of ['itemCode', 'qty', 'uomQty', 'priceType', 'unitPrice', 'needOn', 'purpose']) {
      if (b[f] !== undefined) patch[f] = b[f];
    }
    if (patch.qty !== undefined) {
      const newQty = n(patch.qty);
      if (newQty <= 0) throw pageFail('INVALID_QTY', 'qty 必须 > 0', 400);
      // 规则①：已收货的行不能把订单量改到低于已收（否则收货进度 >100%）
      const received = (target.receivedQty ?? 0) - (target.returnedQty ?? 0);
      if (newQty < received) {
        throw pageFail('BELOW_RECEIVED',
          `第 ${lineNo} 行已收 ${received}，订单量不能改到 ${newQty}（要减请先退货）`, 409);
      }
    }
    if (Object.keys(patch).length === 0) return { orderNo, lineNo, changed: 0 };
    const lines = doc.lines.map((l) => {
      if (l.lineNo !== lineNo) return l;
      const merged = { ...l, ...patch } as EditableLine;
      merged.amount = round2(merged.qty * merged.unitPrice);
      return merged;
    });
    const up = await patchPo(orderNo, version, (d) => ({ ...d, lines, ...recompute(lines) }), 'editLine', { lineNo, patch });
    return { orderNo, lineNo, changed: Object.keys(patch).length, version: Number(up.version), ...recompute(lines), item: up };
  });

  // ── 删行（软删）────────────────────────────────────────────
  routes.set('DELETE purchases/orders/{}/lines/{}', async (input) => {
    const orderNo = need(paramsOf(input)['0'], 'orderNo');
    const lineNo = n(paramsOf(input)['1']);
    const { doc, version } = await load(orderNo);
    if (doc.status === 'closed') throw pageFail('INVALID_STATE', `采购单 ${orderNo} 已关闭，不能删行`, 409);
    const target = doc.lines.find((l) => l.lineNo === lineNo);
    if (!target) throw pageFail('LINE_NOT_FOUND', `采购单 ${orderNo} 无第 ${lineNo} 行`, 404);
    // 已收过货的行不能删（否则入库单指向一个不存在的行）
    if ((target.receivedQty ?? 0) > 0) {
      throw pageFail('LINE_HAS_RECEIPT', `第 ${lineNo} 行已收货 ${target.receivedQty}，不能删（先退货或整单关闭）`, 409);
    }
    const lines = doc.lines.map((l) => (l.lineNo === lineNo ? { ...l, voided: true } as EditableLine : l));
    if (lines.filter((l) => !(l as EditableLine).voided).length === 0) {
      throw pageFail('EMPTY_LINES', '删完就一行不剩了；整单取消请用 close', 409);
    }
    const up = await patchPo(orderNo, version, (d) => ({ ...d, lines, ...recompute(lines) }), 'voidLine', { lineNo });
    return { orderNo, lineNo, voided: true, version: Number(up.version), ...recompute(lines) };
  });

  return routes;
}
