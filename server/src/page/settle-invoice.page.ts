/**
 * settle-invoice.page.ts —— 结算单与开票单的**单头**落地（edit_xsjsdnr、edit_sailBill 补子动作）
 *
 * 两个"老系统只写半张单"的地方，这里是补另一半：
 *
 * ## 1) 开票：老库有 102,699 行明细，却没有一张单头
 * `sailBillDet` 102,699 行、`sailBillCat`（开票单头表）**0 行** —— 明细 100% 是孤儿。
 * 但明细自带 `billId`（票号）与 `sourceBillId`（源单），按 `billId` 分组就能把单头**还原**出来：
 *   单头 = billId + Σamount + 源单集合 + 行数
 * 所以 `POST invoices/rebuild` 直接把孤儿明细重建成有头的票，存新 kind `invoiceSheet`。
 * 这不是编造数据——每个数字都来自明细本身，只是把"缺失的那一层"补上。
 *
 * ## 2) 结算：老库只有 2 单（xsjsdml 2 / xsjsdnr 16），业务基本没用起来
 * 但结算行 `xsjsdnr` 带 `xsfhdh`（发货单号），能追到真实发货 → 新建结算单时**校验每个来源发货单存在**，
 * 避免出现"结算了一张不存在的发货"。
 *
 * 路由：
 *   POST   settlements/draft            建结算单（头+行，校验来源发货单）
 *   POST   settlements/{jsdh}/confirm   确认（把行金额固化为应收）
 *   GET    settlements/{jsdh}           查结算单
 *   POST   invoices/rebuild             从孤儿明细重建开票单头
 *   POST   invoices/draft               手工建开票单（头+行）
 *   POST   invoices/{billId}/issue      开票
 *   GET    invoices/{billId}            查开票单
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface SettleInvoiceRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const SETTLE_INVOICE_PAGES: SettleInvoiceRouteDef[] = [
  { path: 'settlements/draft', method: 'POST', kind: 'command' },
  { path: 'settlements/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'settlements/{}', method: 'GET', kind: 'query' },
  { path: 'invoices/rebuild', method: 'POST', kind: 'command' },
  { path: 'invoices/draft', method: 'POST', kind: 'command' },
  { path: 'invoices/{}/issue', method: 'POST', kind: 'command' },
  { path: 'invoices/{}', method: 'GET', kind: 'query' },
];

export const KIND_SETTLEMENT = 'settlementSheet';
export const KIND_INVOICE_SHEET = 'invoiceSheet';

interface SettleLine {
  lineNo: number;
  shipmentNo: string;
  qtyKg: number;
  qtyPcs: number;
  unitPrice: number;
  amount: number;
  materialCode?: string;
}

interface SettleDoc {
  settlementNo: string;
  customerCode: string;
  settledOn: string;
  currency: string;
  lines: SettleLine[];
  totalAmount: number;
  status: 'draft' | 'confirmed' | 'cancelled';
  version: string;
  _legacyRef?: { kind: string; key: string };
  _history: Array<Record<string, unknown>>;
}

interface InvoiceLine {
  rowOrder: number;
  sourceBillId: string;
  sourceRowOrder?: number;
  amount: number;
}

interface InvoiceDoc {
  invoiceNo: string;
  customerCode?: string;
  issuedOn?: string;
  lines: InvoiceLine[];
  totalAmount: number;
  lineCount: number;
  sourceBills: string[];
  status: 'draft' | 'issued' | 'voided';
  version: string;
  rebuiltFrom?: string;
  _history: Array<Record<string, unknown>>;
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

export function createSettleInvoiceHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 结算单：建（校验来源发货单）─────────────────────────────
  routes.set('POST settlements/draft', async (input) => {
    const b = bodyOf(input);
    const settlementNo = need(str(b.settlementNo), 'settlementNo');
    const customerCode = need(str(b.customerCode), 'customerCode');
    const settledOn = need(str(b.settledOn), 'settledOn');
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '结算单至少一行', 400);

    const tenantId = currentTenantId();
    // 客户必须真实存在（legacy 572 行 或 masterOverlay 新建）
    const cust = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.pubkhxx' and doc->>'khdm'=$2`, [tenantId, customerCode]);
    const custOv = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='masterOverlay' and doc->>'type'='customer'
          and doc->>'code'=$2 and doc->>'action'<>'retire'`, [tenantId, customerCode]);
    if (Number(cust.rows[0]?.c ?? 0) === 0 && Number(custOv.rows[0]?.c ?? 0) === 0) {
      throw pageFail('CUSTOMER_NOT_FOUND', `客户 ${customerCode} 不存在`, 404);
    }

    const lines: SettleLine[] = [];
    for (const [i, raw] of rawLines.entries()) {
      const shipmentNo = need(str(raw.shipmentNo), `lines[${i}].shipmentNo`);
      // 来源发货单必须真实存在（xsfhdml 7,359 行 = 执行实发单头）
      const ship = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data
          where tenant_id=$1 and kind='legacy.full.xsfhdml' and btrim(doc->>'xsfhdh')=$2`, [tenantId, shipmentNo.trim()]);
      if (Number(ship.rows[0]?.c ?? 0) === 0) {
        throw pageFail('SHIPMENT_NOT_FOUND', `lines[${i}] 来源发货单 ${shipmentNo} 不存在（xsfhdml）`, 404);
      }
      const qtyKg = n(raw.qtyKg);
      const unitPrice = n(raw.unitPrice);
      if (qtyKg <= 0) throw pageFail('INVALID_QTY', `lines[${i}].qtyKg 必须 > 0`, 400);
      lines.push({
        lineNo: i + 1,
        shipmentNo: shipmentNo.trim(),
        qtyKg: round2(qtyKg),
        qtyPcs: n(raw.qtyPcs),
        unitPrice,
        amount: round2(raw.amount !== undefined ? n(raw.amount) : qtyKg * unitPrice),
        materialCode: str(raw.materialCode),
      });
    }
    const totalAmount = round2(lines.reduce((s, l) => s + l.amount, 0));
    const store = storeOf();
    if (await store.has(KIND_SETTLEMENT, settlementNo)) {
      throw pageFail('ALREADY_EXISTS', `结算单 ${settlementNo} 已存在`, 409);
    }
    const doc: SettleDoc = {
      settlementNo, customerCode, settledOn,
      currency: str(b.currency) ?? 'CNY',
      lines, totalAmount, status: 'draft', version: '1',
      _legacyRef: typeof b.legacyKey === 'string' ? { kind: 'legacy.full.xsjsdml', key: b.legacyKey } : undefined,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    await store.insert(KIND_SETTLEMENT, settlementNo, doc);
    return { ...doc, id: settlementNo };
  });

  routes.set('POST settlements/{}/confirm', async (input) => {
    const settlementNo = need(paramsOf(input)['0'], 'settlementNo');
    const store = storeOf();
    const cur = await store.get<SettleDoc>(KIND_SETTLEMENT, settlementNo);
    if (!cur) throw pageFail('NOT_FOUND', `结算单 ${settlementNo} 不存在`, 404);
    if (cur.doc.status === 'confirmed') return { settlementNo, status: 'confirmed', replayed: true };
    if (cur.doc.status !== 'draft') {
      throw pageFail('INVALID_TRANSITION', `结算单 ${settlementNo} 当前 ${cur.doc.status}，不能确认`, 409);
    }
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<SettleDoc>(KIND_SETTLEMENT, settlementNo, cur.doc.version, (d) => ({
      ...d, status: 'confirmed', version: next,
      _history: [...d._history, { at: new Date().toISOString(), action: 'confirm', by: currentTenantId(), totalAmount: d.totalAmount }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { settlementNo, status: 'confirmed', totalAmount: up.totalAmount, version: Number(next) };
  });

  routes.set('GET settlements/{}', async (input) => {
    const settlementNo = need(paramsOf(input)['0'], 'settlementNo');
    const store = storeOf();
    const cur = await store.get<SettleDoc>(KIND_SETTLEMENT, settlementNo);
    if (!cur) throw pageFail('NOT_FOUND', `结算单 ${settlementNo} 不存在`, 404);
    return { ...cur.doc, id: settlementNo };
  });

  // ── 开票：从孤儿明细重建单头 ───────────────────────────────
  routes.set('POST invoices/rebuild', async (input) => {
    const b = bodyOf(input);
    const invoiceNo = need(str(b.billId) ?? str(b.invoiceNo), 'billId');
    const tenantId = currentTenantId();
    const rows = await pool.query<{ doc: { billId?: string; amount?: unknown; sourceBillId?: string; sourceType?: string; rowOrder?: unknown } }>(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.sailBillDet' and doc->>'billId'=$2
        order by (doc->>'rowOrder')::int nulls last`, [tenantId, invoiceNo]);
    if (!rows.rowCount) throw pageFail('NOT_FOUND', `开票明细 ${invoiceNo} 不存在（sailBillDet）`, 404);
    const lines: InvoiceLine[] = rows.rows.map((r, i) => ({
      rowOrder: n(r.doc.rowOrder, i + 1),
      sourceBillId: String(r.doc.sourceBillId ?? ''),
      sourceRowOrder: r.doc.rowOrder === undefined ? undefined : n(r.doc.rowOrder),
      amount: round2(n(r.doc.amount)),
    }));
    const totalAmount = round2(lines.reduce((s, l) => s + l.amount, 0));
    const sourceBills = [...new Set(lines.map((l) => l.sourceBillId).filter(Boolean))];
    const store = storeOf();
    const existing = await store.get<InvoiceDoc>(KIND_INVOICE_SHEET, invoiceNo);
    if (existing) {
      return { ...existing.doc, id: invoiceNo, replayed: true };
    }
    const doc: InvoiceDoc = {
      invoiceNo, lines, totalAmount, lineCount: lines.length, sourceBills,
      status: 'draft', version: '1',
      rebuiltFrom: 'legacy.full.sailBillDet',
      _history: [{ at: new Date().toISOString(), action: 'rebuildFromDetail', by: currentTenantId(), lineCount: lines.length }],
    };
    await store.insert(KIND_INVOICE_SHEET, invoiceNo, doc);
    return { ...doc, id: invoiceNo, replayed: false };
  });

  routes.set('POST invoices/draft', async (input) => {
    const b = bodyOf(input);
    const invoiceNo = need(str(b.invoiceNo), 'invoiceNo');
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '开票单至少一行', 400);
    const lines: InvoiceLine[] = rawLines.map((l, i) => {
      const sourceBillId = need(str(l.sourceBillId), `lines[${i}].sourceBillId`);
      const amount = n(l.amount);
      if (amount === 0) throw pageFail('INVALID_AMOUNT', `lines[${i}].amount 不能为 0`, 400);
      return {
        rowOrder: i + 1,
        sourceBillId,
        sourceRowOrder: l.sourceRowOrder === undefined ? undefined : n(l.sourceRowOrder),
        amount: round2(amount),
      };
    });
    const totalAmount = round2(lines.reduce((s, l) => s + l.amount, 0));
    const store = storeOf();
    if (await store.has(KIND_INVOICE_SHEET, invoiceNo)) {
      throw pageFail('ALREADY_EXISTS', `开票单 ${invoiceNo} 已存在`, 409);
    }
    const doc: InvoiceDoc = {
      invoiceNo,
      customerCode: str(b.customerCode),
      issuedOn: str(b.issuedOn),
      lines, totalAmount, lineCount: lines.length,
      sourceBills: [...new Set(lines.map((l) => l.sourceBillId))],
      status: 'draft', version: '1',
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    await store.insert(KIND_INVOICE_SHEET, invoiceNo, doc);
    return { ...doc, id: invoiceNo };
  });

  routes.set('POST invoices/{}/issue', async (input) => {
    const invoiceNo = need(paramsOf(input)['0'], 'invoiceNo');
    const b = bodyOf(input);
    const store = storeOf();
    const cur = await store.get<InvoiceDoc>(KIND_INVOICE_SHEET, invoiceNo);
    if (!cur) throw pageFail('NOT_FOUND', `开票单 ${invoiceNo} 不存在`, 404);
    if (cur.doc.status === 'issued') return { invoiceNo, status: 'issued', replayed: true };
    if (cur.doc.status !== 'draft') {
      throw pageFail('INVALID_TRANSITION', `开票单 ${invoiceNo} 当前 ${cur.doc.status}，不能开票`, 409);
    }
    const next = String(Number(cur.doc.version) + 1);
    const issuedOn = str(b.issuedOn) ?? new Date().toISOString().slice(0, 10);
    const up = await store.patch<InvoiceDoc>(KIND_INVOICE_SHEET, invoiceNo, cur.doc.version, (d) => ({
      ...d, status: 'issued', issuedOn, version: next,
      _history: [...d._history, { at: new Date().toISOString(), action: 'issue', by: currentTenantId(), issuedOn }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { invoiceNo, status: 'issued', issuedOn, totalAmount: up.totalAmount, version: Number(next) };
  });

  routes.set('GET invoices/{}', async (input) => {
    const invoiceNo = need(paramsOf(input)['0'], 'invoiceNo');
    const store = storeOf();
    const cur = await store.get<InvoiceDoc>(KIND_INVOICE_SHEET, invoiceNo);
    if (!cur) throw pageFail('NOT_FOUND', `开票单 ${invoiceNo} 不存在`, 404);
    return { ...cur.doc, id: invoiceNo };
  });

  return routes;
}
