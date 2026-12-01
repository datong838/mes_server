/**
 * legacy-write.page.ts —— 写通道：新实体 CRUD + 订单三态动作
 *
 * 设计决策（为什么不是"给 182 张老表开写接口"）：
 *   老库导入的 `legacy.full.*` 是**历史事实快照**，用于对账与追溯，**必须只读**。
 *   任何写入都进新 kind（业务实体），并在 doc 里带 `_legacyRef` 指回来源快照。
 *   这样"改了哪些、按什么版本改"永远可追，也不会污染 139 万行的导入基线。
 *
 * 路由：
 *   POST   /api/tnet/legacy/write/{kind}           创建（key 冲突 409）
 *   PATCH  /api/tnet/legacy/write/{kind}/{key}     更新（doc.version 做 CAS，不符 409）
 *   DELETE /api/tnet/legacy/write/{kind}/{key}     删除（?version= 必填，防误删）
 *   POST   /api/tnet/orders/draft                  建订单草稿（含汇总口径校验）
 *   POST   /api/tnet/orders/{key}/submit           draft → submitted
 *   POST   /api/tnet/orders/{key}/approve          submitted → approved
 *
 * 两条硬规则（来自第 2、3 步的实证）：
 *   · 汇总只算 `priceType<>0`（第 2 步：主表汇总漏过滤条件的老缺陷）
 *   · 行号用 `lineNo` 稳定值，**不做 cx 级联重排**（第 2 步：老系统重排要同步 4 张表）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface WriteRouteDef {
  path: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  kind: 'command' | 'query';
}

export const LEGACY_WRITE_PAGES: WriteRouteDef[] = [
  { path: 'legacy/write/{}', method: 'POST', kind: 'command' },
  { path: 'legacy/write/{}/{}', method: 'PATCH', kind: 'command' },
  { path: 'legacy/write/{}/{}', method: 'DELETE', kind: 'command' },
  { path: 'orders/draft', method: 'POST', kind: 'command' },
  { path: 'orders/{}/submit', method: 'POST', kind: 'command' },
  { path: 'orders/{}/approve', method: 'POST', kind: 'command' },
];

const KIND_RE = /^[A-Za-z][A-Za-z0-9_.]{0,79}$/;
/** 只读前缀：老库快照与结构记录不许写。 */
const READONLY_PREFIXES = ['legacy.full.', 'legacy.schema.', 'legacy.'];
const KIND_ORDER = 'orderDraft';
const KIND_AUDIT = 'auditEvent';

function assertWritableKind(raw: string | undefined): string {
  const v = (raw ?? '').trim();
  if (!v || !KIND_RE.test(v)) throw pageFail('INVALID_KIND', `kind 非法：${raw}`, 400);
  if (READONLY_PREFIXES.some((p) => v.startsWith(p))) {
    throw pageFail('READONLY_KIND', `${v} 是历史快照，只读；请写业务 kind`, 403);
  }
  return v;
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = asPageInput(input).body;
  if (b === null || typeof b !== 'object' || Array.isArray(b)) {
    throw pageFail('INVALID_BODY', 'body 必须是 JSON 对象', 400);
  }
  return b as Record<string, unknown>;
}

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> }).params ?? {};
}

/** 数字校验：不接受字符串数字（防"12"与 12 混用造成汇总错） */
function reqNum(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw pageFail('INVALID_FIELD', `${field} 必须是数字`, 400);
  return v;
}

function reqStr(v: unknown, field: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少 ${field}`, 400);
  return s;
}

interface OrderLine {
  lineNo: number;
  itemCode: string;
  qty: number;
  uom: string;
  unitPrice: number;
  priceType: number;
}

interface OrderDoc {
  orderNo: string;
  customerCode: string;
  orderedOn: string;
  dueOn?: string;
  lines: OrderLine[];
  status: 'draft' | 'submitted' | 'approved' | 'closed';
  version: string;
  /** 汇总：只累加 priceType<>0 的行（老缺陷修正） */
  totalQty: number;
  totalAmount: number;
  _legacyRef?: { kind: string; key: string };
  _history: Array<{ at: string; action: string; by: string; from?: string; to?: string }>;
}

export function createLegacyWriteHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  const audit = async (action: string, subject: string, detail: Record<string, unknown>) => {
    const store = storeOf();
    const key = `${action}:${subject}:${Date.now()}`;
    await store.put(KIND_AUDIT, key, {
      action, subject, at: new Date().toISOString(),
      by: currentTenantId(), detail,
    });
  };

  // ── 通用创建 ────────────────────────────────────────────────
  routes.set('POST legacy/write/{}', async (input) => {
    const kind = assertWritableKind(paramsOf(input)['0']);
    const body = bodyOf(input);
    const key = reqStr(body.key ?? body.id, 'key');
    const store = storeOf();
    if (await store.has(kind, key)) {
      throw pageFail('ALREADY_EXISTS', `${kind}/${key} 已存在（并发唯一性由 store 保证）`, 409);
    }
    const doc = { ...body, version: '1' };
    delete (doc as { key?: unknown }).key;
    let v: number;
    try {
      v = await store.insert(kind, key, doc);
    } catch (e) {
      // store.insert 自身也会抛，兜底成 409（并发下两次同时 insert）
      if (String((e as Error).message).includes('ALREADY_EXISTS')) {
        throw pageFail('ALREADY_EXISTS', `${kind}/${key} 已存在`, 409);
      }
      throw e;
    }
    await audit('create', `${kind}/${key}`, { version: v });
    return { kind, key, version: v, status: 201 };
  });

  // ── 通用更新（CAS） ─────────────────────────────────────────
  routes.set('PATCH legacy/write/{}/{}', async (input) => {
    const kind = assertWritableKind(paramsOf(input)['0']);
    const key = reqStr(paramsOf(input)['1'], 'key');
    const body = bodyOf(input);
    const expected = reqStr(body.version, 'version');
    const patch = { ...body };
    delete patch.version;
    delete patch.key;

    const store = storeOf();
    const current = await store.get<Record<string, unknown>>(kind, key);
    if (!current) throw pageFail('NOT_FOUND', `${kind}/${key} 不存在`, 404);

    const nextVersion = String(Number(expected) + 1);
    const updated = await store.patch<Record<string, unknown>>(
      kind, key, expected, (cur) => ({ ...cur, ...patch, version: nextVersion }),
    );
    if (!updated) {
      throw pageFail('VERSION_CONFLICT', `版本不符：期望 ${expected}，当前 ${String(current.doc.version)}`, 409);
    }
    await audit('update', `${kind}/${key}`, { from: expected, to: nextVersion });
    return { kind, key, version: Number(nextVersion), doc: updated };
  });

  // ── 通用删除（必须带 version，防误删） ─────────────────────────
  routes.set('DELETE legacy/write/{}/{}', async (input) => {
    const kind = assertWritableKind(paramsOf(input)['0']);
    const key = reqStr(paramsOf(input)['1'], 'key');
    const { query } = asPageInput(input);
    const expected = reqStr(query?.version, 'version（删除必须带当前版本）');
    const store = storeOf();
    const current = await store.get<Record<string, unknown>>(kind, key);
    if (!current) throw pageFail('NOT_FOUND', `${kind}/${key} 不存在`, 404);
    if (String(current.doc.version) !== expected) {
      throw pageFail('VERSION_CONFLICT', `版本不符：期望 ${expected}，当前 ${String(current.doc.version)}`, 409);
    }
    await store.remove(kind, key);
    await audit('delete', `${kind}/${key}`, { version: expected });
    return { kind, key, deleted: true };
  });

  // ── 订单草稿：建单 + 汇总口径 ────────────────────────────────
  routes.set('POST orders/draft', async (input) => {
    const b = bodyOf(input);
    const orderNo = reqStr(b.orderNo, 'orderNo');
    const customerCode = reqStr(b.customerCode, 'customerCode');
    const orderedOn = reqStr(b.orderedOn, 'orderedOn');
    const rawLines = b.lines;
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      throw pageFail('EMPTY_LINES', '订单至少要一行明细', 400);
    }
    // 行号稳定：按数组顺序赋 lineNo，不做 cx 级联
    const lines: OrderLine[] = rawLines.map((raw, i) => {
      const l = raw as Record<string, unknown>;
      return {
        lineNo: typeof l.lineNo === 'number' ? l.lineNo : i + 1,
        itemCode: reqStr(l.itemCode, `lines[${i}].itemCode`),
        qty: reqNum(l.qty, `lines[${i}].qty`),
        uom: reqStr(l.uom ?? 'PCS', `lines[${i}].uom`),
        unitPrice: typeof l.unitPrice === 'number' ? l.unitPrice : 0,
        priceType: typeof l.priceType === 'number' ? l.priceType : 1,
      };
    });
    if (lines.some((l) => l.qty <= 0)) throw pageFail('INVALID_QTY', '明细数量必须 > 0', 400);

    // 汇总只算 priceType<>0 —— 老系统主表汇总漏了这个条件（第 2 步实测缺陷）
    const priced = lines.filter((l) => l.priceType !== 0);
    const totalQty = priced.reduce((s, l) => s + l.qty, 0);
    const totalAmount = priced.reduce((s, l) => s + l.qty * l.unitPrice, 0);

    const store = storeOf();
    if (await store.has(KIND_ORDER, orderNo)) {
      throw pageFail('ALREADY_EXISTS', `订单 ${orderNo} 已存在`, 409);
    }
    const doc: OrderDoc = {
      orderNo, customerCode, orderedOn,
      dueOn: str(b.dueOn),
      lines, status: 'draft', version: '1',
      totalQty, totalAmount,
      _legacyRef: typeof b.legacyKey === 'string' ? { kind: 'legacy.full.khddml', key: b.legacyKey } : undefined,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_ORDER, orderNo, doc);
    await audit('order.createDraft', orderNo, { version: v, totalQty, totalAmount });
    return { orderNo, status: 'draft', version: v, totalQty, totalAmount };
  });

  // ── 订单状态机：draft → submitted → approved ─────────────────
  const transition = (action: 'submit' | 'approve') => async (input: unknown) => {
    const key = reqStr(paramsOf(input)['0'], 'orderNo');
    const store = storeOf();
    const cur = await store.get<OrderDoc>(KIND_ORDER, key);
    if (!cur) throw pageFail('NOT_FOUND', `订单 ${key} 不存在`, 404);
    const from = cur.doc.status;
    const expectFrom = action === 'submit' ? 'draft' : 'submitted';
    const to = action === 'submit' ? 'submitted' : 'approved';
    if (from !== expectFrom) {
      throw pageFail('INVALID_TRANSITION', `订单 ${key} 当前 ${from}，不能 ${action}（要求 ${expectFrom}）`, 409);
    }
    if (action === 'submit' && (!cur.doc.lines || cur.doc.lines.length === 0)) {
      throw pageFail('EMPTY_LINES', '无明细不能提交', 400);
    }
    const nextVersion = String(Number(cur.doc.version) + 1);
    const updated = await store.patch<OrderDoc>(KIND_ORDER, key, cur.doc.version, (d) => ({
      ...d,
      status: to as OrderDoc['status'],
      version: nextVersion,
      _history: [...(d._history ?? []), { at: new Date().toISOString(), action, by: currentTenantId(), from, to }],
    }));
    if (!updated) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    await audit(`order.${action}`, key, { from, to });
    return { orderNo: key, status: to, version: Number(nextVersion) };
  };
  routes.set('POST orders/{}/submit', transition('submit'));
  routes.set('POST orders/{}/approve', transition('approve'));

  return routes;
}

export { KIND_ORDER, KIND_AUDIT };
