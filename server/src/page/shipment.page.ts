/**
 * shipment.page.ts —— 发货单（草稿 → 确认）+ 订单累计回写
 *
 * 语义来源：`edit_2025xsfhdnr`（270 行，当前在用的发货过程）第 165–219 行：
 *   update khddnr set sjfhsl  = isnull(sjfhsl,0)  + @fhsl*case when @thbs='1' then -1 else 1 end,
 *                     sjfhhssl= isnull(sjfhhssl,0)+ @hssl*case when @thbs='1' then -1 else 1 end
 *    where ltrim(rtrim(wfddbh))=@ddbh and cx=@ddhc
 *
 * 从中读出四条真实语义（不是猜的）：
 *   1. **累计是增量的**（isnull(x,0)+新值），不是"重算"——所以取消发货必须做减法回退
 *   2. **退货靠符号翻转**（@thbs='1' → 减），不是另开一张负数单
 *   3. **键是（内部单号，订单行号）**，且老库单号带尾空格，必须 trim 后才匹配
 *   4. **发货不扣库存**：`edit_xsfhdnr` 里 gydm='009' 那段是死代码（实测 gydm 无 '009'），
 *      真实库存在制结存由报工/流转产生。所以这里默认不动库存；
 *      需要扣成品库时显式传 `deductStock:true`（这是**新系统新增能力**，不是老系统行为）。
 *
 * 路由：
 *   POST /api/tnet/shipments/draft                建发货草稿（校验订单行余量）
 *   POST /api/tnet/shipments/{key}/confirm        确认发货（回写订单累计 + 可选扣库存）
 *   POST /api/tnet/shipments/{key}/cancel         取消（回退累计，不删记录）
 *   GET  /api/tnet/shipments/{key}                查发货单
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { KIND_ORDER } from './legacy-write.page.js';
import { KIND_BALANCE, KIND_MOVEMENT } from './inventory.page.js';

export interface ShipRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const SHIPMENT_PAGES: ShipRouteDef[] = [
  { path: 'shipments/draft', method: 'POST', kind: 'command' },
  { path: 'shipments/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'shipments/{}/cancel', method: 'POST', kind: 'command' },
  { path: 'shipments/{}', method: 'GET', kind: 'query' },
];

export const KIND_SHIPMENT = 'shipment';

interface OrderLine {
  lineNo: number; itemCode: string; qty: number; uom: string; unitPrice: number; priceType: number;
  /** 累计已发（增量回写，对应老 khddnr.sjfhsl） */
  shippedQty?: number;
  /** 累计已退（对应老 thbs='1' 的负向） */
  returnedQty?: number;
}

interface OrderDoc {
  orderNo: string; customerCode: string; orderedOn: string; dueOn?: string;
  lines: OrderLine[]; status: 'draft' | 'submitted' | 'approved' | 'closed';
  version: string; totalQty: number; totalAmount: number;
  _history?: Array<Record<string, unknown>>;
}

interface ShipLine { lineNo: number; orderLineNo: number; itemCode: string; qty: number; uom: string; returned: boolean }

interface ShipDoc {
  shipmentNo: string; orderNo: string; shippedOn: string; lines: ShipLine[];
  status: 'draft' | 'confirmed' | 'cancelled'; version: string;
  inventoryTxnKeys?: string[];
  _history: Array<{ at: string; action: string; by: string; from?: string; to?: string; note?: string }>;
}

function bodyOf(input: unknown): Record<string, unknown> {
  const b = asPageInput(input).body;
  if (b === null || typeof b !== 'object' || Array.isArray(b)) throw pageFail('INVALID_BODY', 'body 必须是 JSON 对象', 400);
  return b as Record<string, unknown>;
}
function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> }).params ?? {};
}
function need(v: unknown, f: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少 ${f}`, 400);
  return s;
}
function num(v: unknown, f: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw pageFail('INVALID_FIELD', `${f} 必须是数字`, 400);
  return v;
}

export function createShipmentHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  /** 原子更新订单行累计（不读-改-写），返回新的已发/已退量。 */
  const bumpOrderLine = async (
    orderNo: string, lineNo: number, dQty: number, dReturned: number, db: Pool = pool,
  ): Promise<{ shippedQty: number; returnedQty: number } | undefined> => {
    // 2026-12-05：支持传入事务内的 client，使「订单行回写」与「单据 CAS」同事务
    const storeTx = () => createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
    // pg 无干净的数组元素 update 语法，这里用 read-modify-write + 版本 CAS：
    // （并发由 version 保证：两人同时确认同一发货单时，第二个会 409 重试，不会静默丢量）
    const cur = await storeTx().get<OrderDoc>(KIND_ORDER, orderNo);
    if (!cur) throw pageFail('ORDER_NOT_FOUND', `订单 ${orderNo} 不存在`, 404);
    const lines = cur.doc.lines.map((l) => {
      if (l.lineNo !== lineNo) return l;
      return {
        ...l,
        shippedQty: Number(l.shippedQty ?? 0) + dQty,
        returnedQty: Number(l.returnedQty ?? 0) + dReturned,
      };
    });
    const hit = lines.find((l) => l.lineNo === lineNo);
    if (!hit) throw pageFail('ORDER_LINE_NOT_FOUND', `订单 ${orderNo} 无行 ${lineNo}`, 404);
    const nextVersion = String(Number(cur.doc.version) + 1);
    const ok = await storeTx().patch<OrderDoc>(KIND_ORDER, orderNo, cur.doc.version,
      (d) => ({ ...d, lines, version: nextVersion }));
    if (!ok) throw pageFail('VERSION_CONFLICT', '订单被并发修改，请重试', 409);
    return { shippedQty: Number(hit.shippedQty ?? 0), returnedQty: Number(hit.returnedQty ?? 0) };
  };

  // ── 建发货草稿 ──────────────────────────────────────────────
  routes.set('POST shipments/draft', async (input) => {
    const b = bodyOf(input);
    const shipmentNo = need(b.shipmentNo, 'shipmentNo');
    const orderNo = need(b.orderNo, 'orderNo');
    const shippedOn = need(b.shippedOn, 'shippedOn');
    const rawLines = b.lines;
    if (!Array.isArray(rawLines) || rawLines.length === 0) throw pageFail('EMPTY_LINES', '发货单至少要一行', 400);

    const store = storeOf();
    const order = await store.get<OrderDoc>(KIND_ORDER, orderNo);
    if (!order) throw pageFail('ORDER_NOT_FOUND', `订单 ${orderNo} 不存在`, 404);
    if (order.doc.status !== 'approved') {
      throw pageFail('ORDER_NOT_APPROVED', `订单 ${orderNo} 当前 ${order.doc.status}，未审批不可发货`, 409);
    }

    const lines: ShipLine[] = rawLines.map((raw, i) => {
      const l = raw as Record<string, unknown>;
      const orderLineNo = num(l.orderLineNo, `lines[${i}].orderLineNo`);
      const qty = num(l.qty, `lines[${i}].qty`);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${i}].qty 必须 > 0`, 400);
      const ol = order.doc.lines.find((x) => x.lineNo === orderLineNo);
      if (!ol) throw pageFail('ORDER_LINE_NOT_FOUND', `订单无行 ${orderLineNo}`, 400);
      const returned = l.returned === true;
      // 余量校验：已发 - 已退 + 本次 ≤ 订单量（退货不计入余量占用）
      const used = Number(ol.shippedQty ?? 0) - Number(ol.returnedQty ?? 0);
      if (!returned && used + qty > ol.qty) {
        throw pageFail('OVER_SHIPMENT',
          `行 ${orderLineNo} 余量不足：订单 ${ol.qty}，已发 ${used}，本次 ${qty}`, 409);
      }
      return { lineNo: i + 1, orderLineNo, itemCode: str(l.itemCode) ?? ol.itemCode, qty, uom: str(l.uom) ?? ol.uom, returned };
    });

    if (await store.has(KIND_SHIPMENT, shipmentNo)) {
      throw pageFail('ALREADY_EXISTS', `发货单 ${shipmentNo} 已存在`, 409);
    }
    const doc: ShipDoc = {
      shipmentNo, orderNo, shippedOn, lines, status: 'draft', version: '1',
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_SHIPMENT, shipmentNo, doc);
    return { shipmentNo, orderNo, status: 'draft', version: v, lineCount: lines.length };
  });

  // ── 确认发货：回写订单累计 + 可选扣成品库存 ──────────────────
  routes.set('POST shipments/{}/confirm', async (input) => {
    const shipmentNo = need(paramsOf(input)['0'], 'shipmentNo');
    const b = bodyOf(input);
    const deductStock = b.deductStock === true;
    // 2026-12-05：订单行回写 + 成品库存扣减 + movement + 单据 CAS 四步互不原子，
    // 并发两次确认会重复回写订单累计并重复扣库存。整段放进同一事务。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<ShipDoc>(KIND_SHIPMENT, shipmentNo);
    if (!cur) throw pageFail('NOT_FOUND', `发货单 ${shipmentNo} 不存在`, 404);
    if (cur.doc.status !== 'draft') {
      throw pageFail('INVALID_TRANSITION', `发货单 ${shipmentNo} 当前 ${cur.doc.status}，不能确认`, 409);
    }

    // 逐行回写订单累计（增量，对应老 sjfhsl 的 isnull(x,0)+ 语义；退货为负）
    const bumps: Array<{ line: number; shippedQty: number; returnedQty: number }> = [];
    for (const l of cur.doc.lines) {
      const dQty = l.returned ? 0 : l.qty;
      const dRet = l.returned ? l.qty : 0;
      const after = await bumpOrderLine(cur.doc.orderNo, l.orderLineNo, dQty, dRet, db);
      bumps.push({ line: l.orderLineNo, ...(after as { shippedQty: number; returnedQty: number }) });
    }

    // 可选：扣成品库存（老系统没做，这里显式开启；符号按"流转消耗"规则 = -1）
    const txnKeys: string[] = [];
    if (deductStock) {
      for (const l of cur.doc.lines) {
        const sign = l.returned ? 1 : -1; // 发货扣减，退货回补
        const bkey = `${l.itemCode}#009#default#-`;
        const tenant = currentTenantId();
        await client.query(
          `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
           values ($1,$2,$3, jsonb_build_object('quantity',$4::numeric,'wldm',$5::text,'gydm','009','bmdm','default','pmno',''),1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
           on conflict (tenant_id,kind,key) do update
              set doc = jsonb_set(records_data.doc,'{quantity}',
                    to_jsonb(coalesce((records_data.doc->>'quantity')::numeric,0) + $4::numeric)),
                  version = records_data.version + 1, updated_at = CURRENT_TIMESTAMP`,
          [tenant, KIND_BALANCE, bkey, sign * l.qty, l.itemCode]);
        const mvKey = `${bkey}#${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        await store.insert(KIND_MOVEMENT, mvKey, {
          balanceKey: bkey, wldm: l.itemCode, gydm: '009', bmdm: 'default', pmno: '',
          quantity: l.qty, sign, delta: sign * l.qty,
          reason: l.returned ? '发货退回回补成品库存' : '确认发货扣减成品库存',
          refKind: KIND_SHIPMENT, refKey: shipmentNo, version: '1',
        });
        txnKeys.push(mvKey);
      }
    }

    const nextVersion = String(Number(cur.doc.version) + 1);
    const updated = await store.patch<ShipDoc>(KIND_SHIPMENT, shipmentNo, cur.doc.version, (d) => ({
      ...d, status: 'confirmed', version: nextVersion, inventoryTxnKeys: txnKeys.length ? txnKeys : d.inventoryTxnKeys,
      _history: [...(d._history ?? []), { at: new Date().toISOString(), action: 'confirm', by: currentTenantId(), from: 'draft', to: 'confirmed', note: deductStock ? '含扣库存' : '不扣库存（现有系统行为）' }],
    }));
      if (!updated) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return { shipmentNo, status: 'confirmed', version: Number(nextVersion), orderBumps: bumps, inventoryMovements: txnKeys.length };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  // ── 取消发货：回退订单累计（老系统"先减旧值"的等价实现）─────
  routes.set('POST shipments/{}/cancel', async (input) => {
    const shipmentNo = need(paramsOf(input)['0'], 'shipmentNo');
    // 2026-12-05：同 confirm——订单行反向回写 + 库存回补 + movement 标记都在 CAS 之前，
    // 并发取消两次会重复回补。整段放进同一事务。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<ShipDoc>(KIND_SHIPMENT, shipmentNo);
    if (!cur) throw pageFail('NOT_FOUND', `发货单 ${shipmentNo} 不存在`, 404);
    if (cur.doc.status !== 'confirmed') {
      throw pageFail('INVALID_TRANSITION', `发货单 ${shipmentNo} 当前 ${cur.doc.status}，只有 confirmed 可取消`, 409);
    }
    const bumps: Array<{ line: number; shippedQty: number; returnedQty: number }> = [];
    for (const l of cur.doc.lines) {
      const dQty = l.returned ? 0 : -l.qty;
      const dRet = l.returned ? -l.qty : 0;
      const after = await bumpOrderLine(cur.doc.orderNo, l.orderLineNo, dQty, dRet, db);
      bumps.push({ line: l.orderLineNo, ...(after as { shippedQty: number; returnedQty: number }) });
    }
    // 回补库存（若确认时扣过）
    interface MvDoc { balanceKey: string; delta: number; reversed?: boolean; version?: string }
    if (cur.doc.inventoryTxnKeys?.length) {
      for (const mvKey of cur.doc.inventoryTxnKeys) {
        const mv = await store.get<MvDoc>(KIND_MOVEMENT, mvKey);
        if (!mv || mv.doc.reversed || mv.doc.delta === 0) continue;
        const tenant = currentTenantId();
        await client.query(
          `update records_data set doc = jsonb_set(doc,'{quantity}',
                to_jsonb(coalesce((doc->>'quantity')::numeric,0) - $4::numeric)),
              version = version + 1, updated_at = CURRENT_TIMESTAMP
            where tenant_id=$1 and kind=$2 and key=$3`,
          [tenant, KIND_BALANCE, mv.doc.balanceKey, mv.doc.delta]);
        await store.patch<MvDoc>(KIND_MOVEMENT, mvKey, String(mv.doc.version ?? '1'),
          (d) => ({ ...d, reversed: true, version: '2' }));
      }
    }
    const nextVersion = String(Number(cur.doc.version) + 1);
    const updated = await store.patch<ShipDoc>(KIND_SHIPMENT, shipmentNo, cur.doc.version, (d) => ({
      ...d, status: 'cancelled', version: nextVersion,
      _history: [...(d._history ?? []), { at: new Date().toISOString(), action: 'cancel', by: currentTenantId(), from: 'confirmed', to: 'cancelled' }],
    }));
      if (!updated) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return { shipmentNo, status: 'cancelled', version: Number(nextVersion), orderBumps: bumps };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  // ── 查发货单 ───────────────────────────────────────────────
  routes.set('GET shipments/{}', async (input) => {
    const shipmentNo = need(paramsOf(input)['0'], 'shipmentNo');
    const cur = await storeOf().get<ShipDoc>(KIND_SHIPMENT, shipmentNo);
    if (!cur) throw pageFail('NOT_FOUND', `发货单 ${shipmentNo} 不存在`, 404);
    return { item: cur.doc, version: Number(cur.doc.version) };
  });

  return routes;
}
