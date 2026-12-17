/**
 * material-inbound.page.ts —— 材料入库单（草稿 → 确认 → 取消）+ 采购行收货回写
 *
 * 语义来源：`edit_new_clrkd`（247 行，2025-04 版，现行）与 `edit_clrkd`（245 行，旧版）。
 * 真实数据：`clrkdml` 4,610 单 / `clrkdnr` 9,808 行 / 退货 4 单 / 平均 2.1 行每单。
 *
 * 从老过程读出的语义，以及**用数据验证后打了折的部分**：
 *
 *   ✅ 真在用（已承接）
 *     - 退货用 `returnFlag=1` 符号翻转（4 单实测），不另开负数单
 *     - 单头字段：供应商、入库时间、金额、对方仓库、入库方式、经手人、发票号、单据类型
 *     - 行字段：材料、数量、换算数量、单价、单件重、金额、税额、税率、批号、采购单号、送货单号
 *     - 明细删空则删单头，否则重算单头金额（`je = sum(明细 je)`）
 *
 *   ❌ 死代码 / 从未生效（不承接，改为结构化实现）
 *     - `cgdh` 是「末开标→已开票」的字符串协议 `'<0001#90=1><0002#80_2>]'`，
 *       过程里逐字符解析并回写 `cljhcgdnr.shsl`。**实测 9,209 行采购明细中含 '#' 的 0 行**
 *       → 这套协议从未被写入过。新系统改用结构化的 `poLineRef:{poNo,lineNo}` 直接回写。
 *     - 状态字段 `rkms/jzzt/rkdzt/rkly/wllx` 在 4,610 行里**全部是单一常量**
 *       （01/01/01/01/02），从未流转 → 新系统做成真正的状态机（draft/confirmed/cancelled）。
 *     - 行号 `cx` 级联重排（`cx = cx - 1 where cx > @cx`）：实测 9,808 行中 cx=1 恰好 4,610
 *       即"单头数"，说明重排确实在跑，但也意味着**行号不稳定**。新系统用 lineNo 稳定值。
 *
 * 老系统**没有**的能力（新系统新增，显式标注）：
 *   - 入库不动任何库存（`edit_new_clrkd` 全文没有 update 库存表）→ 默认 `stockEffect:false`，
 *     需要时显式开启（记并入参库存的"采购入库"方向）。
 *   - 没有超收校验 → 新系统在确认时校验采购行余量（`allowOverReceive` 可放开）。
 *
 * 路由：
 *   POST /api/tnet/materials/inbound/draft      建入库单草稿
 *   POST /api/tnet/materials/inbound/{}/confirm 确认入库（回写采购行收货数 + 可选加库存）
 *   POST /api/tnet/materials/inbound/{}/cancel  取消（回退收货数与库存，不删记录）
 *   GET  /api/tnet/materials/inbound/{}         查入库单
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { bumpPurchaseReceived, reversePurchaseQty } from './purchase-order.page.js';

export interface InboundRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const MATERIAL_INBOUND_PAGES: InboundRouteDef[] = [
  { path: 'materials/inbound/draft', method: 'POST', kind: 'command' },
  { path: 'materials/inbound/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'materials/inbound/{}/cancel', method: 'POST', kind: 'command' },
  { path: 'materials/inbound/{}', method: 'GET', kind: 'query' },
];

export const KIND_MATERIAL_INBOUND = 'materialInbound';

/** 入库方式字典（实测 pubdmxx lb='rkms'）：01=材料采购 02=材料回收 */
export const RECEIPT_MODES = ['01', '02'] as const;

export interface InboundLine {
  lineNo: number;
  itemCode: string;
  qty: number;
  /** 换算数量（老 hssl，支/件数） */
  uomQty?: number;
  unitPrice: number;
  /** 单件重（老 csj），用于重量口径 */
  unitWeightKg?: number;
  amount: number;
  taxRate?: number;
  taxAmount?: number;
  lotNo?: string;
  /** 结构化采购行引用，替代老 cgdh 字符串协议（该协议实测 0 行，从未使用） */
  poLineRef?: { poNo: string; lineNo: number };
  deliveryNo?: string;
  destinationLocation?: string;
  remark?: string;
}

export interface InboundDoc {
  receiptNo: string;
  receivedOn: string;
  supplierCode: string;
  receiptMode: string;
  invoiceNo?: string;
  handlerCode?: string;
  documentKind?: string;
  /** 退货单（对应老 clrkdml.returnFlag=1） */
  isReturn: boolean;
  status: 'draft' | 'confirmed' | 'cancelled';
  version: string;
  lines: InboundLine[];
  totalAmount: number;
  stockEffect: boolean;
  inventoryMovementKeys?: string[];
  poBumps?: Array<Record<string, unknown>>;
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

export function createMaterialInboundHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  routes.set('POST materials/inbound/draft', async (input) => {
    const b = bodyOf(input);
    const receiptNo = need(str(b.receiptNo), 'receiptNo');
    const receivedOn = need(str(b.receivedOn), 'receivedOn');
    const supplierCode = need(str(b.supplierCode), 'supplierCode');
    const receiptMode = str(b.receiptMode) ?? '01';
    if (!RECEIPT_MODES.includes(receiptMode as (typeof RECEIPT_MODES)[number])) {
      throw pageFail('INVALID_RECEIPT_MODE', `入库方式非法：${receiptMode}（01 材料采购 / 02 材料回收）`, 400);
    }
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '入库单至少一行', 400);

    const lines: InboundLine[] = rawLines.map((r, idx) => {
      const itemCode = need(str(r.itemCode), `lines[${idx}].itemCode`);
      const qty = num(r.qty);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${idx}].qty 必须大于 0`, 400);
      const unitPrice = num(r.unitPrice);
      const po = r.poLineRef as { poNo?: string; lineNo?: number } | undefined;
      return {
        lineNo: idx + 1,
        itemCode,
        qty,
        uomQty: r.uomQty === undefined ? undefined : num(r.uomQty),
        unitPrice,
        unitWeightKg: r.unitWeightKg === undefined ? undefined : num(r.unitWeightKg),
        amount: Math.round(qty * unitPrice * 100) / 100,
        taxRate: r.taxRate === undefined ? undefined : num(r.taxRate),
        taxAmount: r.taxAmount === undefined ? undefined : num(r.taxAmount),
        lotNo: str(r.lotNo),
        poLineRef: po && po.poNo && typeof po.lineNo === 'number'
          ? { poNo: String(po.poNo), lineNo: po.lineNo }
          : undefined,
        deliveryNo: str(r.deliveryNo),
        destinationLocation: str(r.destinationLocation),
        remark: str(r.remark),
      };
    });

    const store = storeOf();
    if (await store.has(KIND_MATERIAL_INBOUND, receiptNo)) {
      throw pageFail('ALREADY_EXISTS', `入库单 ${receiptNo} 已存在`, 409);
    }
    const totalAmount = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
    const doc: InboundDoc = {
      receiptNo, receivedOn, supplierCode, receiptMode,
      invoiceNo: str(b.invoiceNo), handlerCode: str(b.handlerCode), documentKind: str(b.documentKind),
      isReturn: b.isReturn === true,
      status: 'draft', version: '1', lines, totalAmount, stockEffect: b.stockEffect === true,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_MATERIAL_INBOUND, receiptNo, doc);
    return { receiptNo, status: 'draft', version: v, lineCount: lines.length, totalAmount, isReturn: doc.isReturn };
  });

  routes.set('POST materials/inbound/{}/confirm', async (input) => {
    const receiptNo = need(paramsOf(input)['0'], 'receiptNo');
    const b = bodyOf(input);
    // 2026-12-05：确认入库 = 采购行回写 + 库存并入 + movement 落账 + 单据 CAS，四步无事务且补偿在前；
    // 并发两次确认会重复并入库存（与出库取消同构）。整段放进同一事务。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<InboundDoc>(KIND_MATERIAL_INBOUND, receiptNo);
    if (!cur) throw pageFail('NOT_FOUND', `入库单 ${receiptNo} 不存在`, 404);
    if (cur.doc.status !== 'draft') {
      throw pageFail('INVALID_TRANSITION', `入库单 ${receiptNo} 当前 ${cur.doc.status}，不能确认`, 409);
    }
    const allowOver = b.allowOverReceive === true;
    const stockEffect = b.stockEffect === true || cur.doc.stockEffect;

    // ① 回写采购行收货数（结构化引用；旧 cgdh 字符串协议实测 0 行已废弃）
    const poBumps: Array<Record<string, unknown>> = [];
    for (const l of cur.doc.lines) {
      if (!l.poLineRef) continue;
      try {
        const after = await bumpPurchaseReceived(db, l.poLineRef.poNo, l.poLineRef.lineNo, l.qty, cur.doc.isReturn);
        poBumps.push({ receiptLine: l.lineNo, ...after });
      } catch (e) {
        if (allowOver) {
          poBumps.push({ receiptLine: l.lineNo, skipped: (e as Error).message });
          continue;
        }
        throw e;
      }
    }

    // ② 可选：并入物料库存（老系统入库不动库存，这是新增能力）
    const mvKeys: string[] = [];
    if (stockEffect) {
      const tenant = currentTenantId();
      for (const l of cur.doc.lines) {
        const sign = cur.doc.isReturn ? -1 : 1;
        // 物料库存 bucket 按 (物料, 仓库) —— 不能按"业务动作"分桶，否则采购入库与生产领用各记一本账，永远对不平
        const bkey = `${l.itemCode}#WH#default`;
        await client.query(
          `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
           values ($1,'inventoryBalance',$2,
                   jsonb_build_object('quantity',$3::numeric,'wldm',$4::text,'gydm','采购','bmdm','default','pmno','','lotNo',$5::text),
                   1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
           on conflict (tenant_id,kind,key) do update
              set doc = jsonb_set(records_data.doc,'{quantity}',
                    to_jsonb(coalesce((records_data.doc->>'quantity')::numeric,0) + $3::numeric)),
                  version = records_data.version + 1, updated_at = CURRENT_TIMESTAMP`,
          [tenant, bkey, sign * l.qty, l.itemCode, l.lotNo ?? ''],
        );
        const mvKey = `${bkey}#${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        await store.insert('inventoryMovement', mvKey, {
          balanceKey: bkey, wldm: l.itemCode, gydm: '采购', bmdm: 'default', pmno: '',
          quantity: l.qty, sign, delta: sign * l.qty,
          reason: cur.doc.isReturn ? '采购退货出库' : '采购入库',
          refKind: KIND_MATERIAL_INBOUND, refKey: receiptNo, version: '1',
        });
        mvKeys.push(mvKey);
      }
    }

    const nextVersion = String(Number(cur.doc.version) + 1);
    const up = await store.patch<InboundDoc>(KIND_MATERIAL_INBOUND, receiptNo, cur.doc.version, (d) => ({
      ...d, status: 'confirmed', version: nextVersion, stockEffect,
      inventoryMovementKeys: mvKeys.length ? mvKeys : d.inventoryMovementKeys,
      poBumps,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'confirm', by: currentTenantId(),
        from: 'draft', to: 'confirmed',
        note: `${stockEffect ? '并入库存' : '不动库存（现有系统行为）'}${cur.doc.isReturn ? '｜退货' : ''}`,
      }],
    }));
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return {
        receiptNo, status: 'confirmed', version: Number(nextVersion),
        poBumps, inventoryMovements: mvKeys.length, stockEffect,
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  routes.set('POST materials/inbound/{}/cancel', async (input) => {
    const receiptNo = need(paramsOf(input)['0'], 'receiptNo');
    // 2026-12-05：与出库取消同构的并发缺陷——冲销（采购行反向 + 库存反向 + movement 标记）
    // 全部发生在单据 CAS 之前且无事务；并发两次会重复冲销。整段放进同一事务。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<InboundDoc>(KIND_MATERIAL_INBOUND, receiptNo);
    if (!cur) throw pageFail('NOT_FOUND', `入库单 ${receiptNo} 不存在`, 404);
    if (cur.doc.status !== 'confirmed') {
      throw pageFail('INVALID_TRANSITION', `入库单 ${receiptNo} 当前 ${cur.doc.status}，只能取消已确认的单`, 409);
    }
    // 冲销：采购行反向回写 + 库存反向变动（不删记录）
    const reverted: Array<Record<string, unknown>> = [];
    for (const l of cur.doc.lines) {
      if (!l.poLineRef) continue;
      const after = await reversePurchaseQty(
        db, l.poLineRef.poNo, l.poLineRef.lineNo, l.qty, cur.doc.isReturn,
      );
      reverted.push({ receiptLine: l.lineNo, ...after });
    }
    if (cur.doc.inventoryMovementKeys?.length) {
      const tenant = currentTenantId();
      for (const mvKey of cur.doc.inventoryMovementKeys) {
        const mv = await store.get<{ balanceKey: string; delta: number; version?: string }>('inventoryMovement', mvKey);
        if (!mv) continue;
        await client.query(
          `update records_data
              set doc = jsonb_set(doc,'{quantity}', to_jsonb(coalesce((doc->>'quantity')::numeric,0) - $3::numeric)),
                  version = version + 1, updated_at = CURRENT_TIMESTAMP
            where tenant_id=$1 and kind='inventoryBalance' and key=$2`,
          [tenant, mv.doc.balanceKey, mv.doc.delta],
        );
        await store.patch<Record<string, unknown>>('inventoryMovement', mvKey, String(mv.doc.version ?? '1'),
          (d) => ({ ...d, reversed: true, version: '2' }));
      }
    }
    const nextVersion = String(Number(cur.doc.version) + 1);
    const up = await store.patch<InboundDoc>(KIND_MATERIAL_INBOUND, receiptNo, cur.doc.version, (d) => ({
      ...d, status: 'cancelled', version: nextVersion,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'cancel', by: currentTenantId(),
        from: 'confirmed', to: 'cancelled',
      }],
    }));
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return { receiptNo, status: 'cancelled', version: Number(nextVersion), poReverts: reverted };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  routes.set('GET materials/inbound/{}', async (input) => {
    const receiptNo = need(paramsOf(input)['0'], 'receiptNo');
    const store = storeOf();
    const cur = await store.get<InboundDoc>(KIND_MATERIAL_INBOUND, receiptNo);
    if (!cur) throw pageFail('NOT_FOUND', `入库单 ${receiptNo} 不存在`, 404);
    return { item: cur.doc };
  });

  return routes;
}
