/**
 * subcontract.page.ts —— 委外加工：外发（发出）与收回
 *
 * 语义来源：`edit_outDoCkd`（532 行，外发）、`edit_outDoRkd`（575 行，收回）。
 * 真实数据：`outDoCkdCata` 1,697 单 / `outDoCkDetails` 6,961 行；`outDoRkdCata` 1,985 单 / `outDoRkDetails` 9,063 行。
 *
 * 从老过程读出的语义，以及**用数据验证后打了折的部分**：
 *
 *   ✅ 真在用
 *     - **`isMaterialFlag` 区分「外发材料」与「外发产品」**（6,961 行全有值）——同一个单据里两种行混排
 *     - 明细带 `ph`（批号，4,971/6,961 有值）与 `cpdm`（产品码，4,971 有值）、`cldm`（材料码，1,990 有值）
 *     - 收回单的 `jzzt`（记账状态）有真实流转：NULL 1,934 / 01 有 40 / 02 有 11
 *
 *   ❌ 死代码 / 从未生效（不承接）
 *     - **订单工序余量回写 `khddcpzpgxb.ylsl += baseQuantity` 整段被注释**
 *       （`del by zxd on 2024-11-09`），实测 `ylsl` **非零 0 / 67,379 行**。
 *     - **采购行扣减要「除以长度倍数」**：`shsl = isnull(shsl,0) - baseQuantity /
 *       case when lenMulti<>0 then lenMulti else 1 end` —— 实测 `lenMulti` **9,209 行全为 0**，
 *       所以除法永远走 `else 1`，等价于直接减。新系统不引入 lenMulti 概念（保留字段但不参与计算）。
 *     - `outDeliveryFlag` / `adjustFlag` 实测全为 0，从未置 1。
 *
 * 老系统**没有**的能力（新系统新增）：
 *   - 外发/收回不校验累计量（可以无限外发）→ 新系统校验「收回累计 ≤ 外发累计 + 允许损耗」
 *   - 收回与库存完全不联动（outDoRk 过程里没有 update 库存表）→ 默认不动，`stockEffect` 显式开启
 *
 * 路由：
 *   POST /api/tnet/subcontracts/dispatch/draft      建外发单
 *   POST /api/tnet/subcontracts/dispatch/{}/confirm 确认外发（可选扣采购行收货数）
 *   POST /api/tnet/subcontracts/receipt/draft       建收回单（校验累计量）
 *   POST /api/tnet/subcontracts/receipt/{}/confirm  确认收回（可选入在制结存）
 *   GET  /api/tnet/subcontracts/dispatch/{}         查外发单
 *   GET  /api/tnet/subcontracts/receipt/{}          查收回单
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';
import { reversePurchaseQty } from './purchase-order.page.js';

export interface SubcontractRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const SUBCONTRACT_PAGES: SubcontractRouteDef[] = [
  { path: 'subcontracts/dispatch/draft', method: 'POST', kind: 'command' },
  { path: 'subcontracts/dispatch/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'subcontracts/receipt/draft', method: 'POST', kind: 'command' },
  { path: 'subcontracts/receipt/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'subcontracts/dispatch/{}', method: 'GET', kind: 'query' },
  { path: 'subcontracts/receipt/{}', method: 'GET', kind: 'query' },
];

export const KIND_SUBCONTRACT_DISPATCH = 'subcontractDispatch';
export const KIND_SUBCONTRACT_RECEIPT = 'subcontractReceipt';

export interface SubcontractLine {
  lineNo: number;
  /** 产品码（老 cpdm；外发产品时必填） */
  productCode?: string;
  /** 材料码（老 cldm；外发材料时必填） */
  materialCode?: string;
  /** 是否材料行（老 isMaterialFlag，实测 6,961 行全有值） */
  isMaterial: boolean;
  lotNo?: string;
  specNo?: string;
  qty: number;
  weightKg?: number;
  colorCode?: string;
  operationCode?: string;
  /** 关联采购行（老 cgdh+cgdhc；确认时扣 shsl） */
  poLineRef?: { poNo: string; lineNo: number };
  /** 收回时：是否报废（老 scrapFlag） */
  scrap?: boolean;
  remark?: string;
}

export interface SubcontractDoc {
  docNo: string;
  supplierCode: string;
  occurredOn: string;
  vehicleNo?: string;
  carrierCode?: string;
  departmentCode?: string;
  remark?: string;
  status: 'draft' | 'confirmed';
  version: string;
  lines: SubcontractLine[];
  stockEffect: boolean;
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

export function createSubcontractHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  const buildLines = (raw: Record<string, unknown>[], prefix: string): SubcontractLine[] =>
    raw.map((r, idx) => {
      const qty = num(r.qty);
      if (qty <= 0) throw pageFail('INVALID_QTY', `${prefix}[${idx}].qty 必须大于 0`, 400);
      const isMaterial = r.isMaterial === true;
      const productCode = str(r.productCode);
      const materialCode = str(r.materialCode);
      if (!isMaterial && !productCode) {
        throw pageFail('MISSING_PRODUCT_CODE', `${prefix}[${idx}] 非材料行必须给 productCode`, 400);
      }
      const po = r.poLineRef as { poNo?: string; lineNo?: number } | undefined;
      return {
        lineNo: idx + 1,
        productCode, materialCode, isMaterial,
        lotNo: str(r.lotNo), specNo: str(r.specNo), qty,
        weightKg: r.weightKg === undefined ? undefined : num(r.weightKg),
        colorCode: str(r.colorCode),
        operationCode: str(r.operationCode),
        poLineRef: po && po.poNo && typeof po.lineNo === 'number'
          ? { poNo: String(po.poNo), lineNo: po.lineNo } : undefined,
        scrap: r.scrap === true,
        remark: str(r.remark),
      };
    });

  // ── 外发 ──────────────────────────────────────────────────
  routes.set('POST subcontracts/dispatch/draft', async (input) => {
    const b = bodyOf(input);
    const docNo = need(str(b.docNo), 'docNo');
    const supplierCode = need(str(b.supplierCode), 'supplierCode');
    const occurredOn = need(str(b.occurredOn), 'occurredOn');
    const raw = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (raw.length === 0) throw pageFail('EMPTY_LINES', '外发单至少一行', 400);
    const store = storeOf();
    if (await store.has(KIND_SUBCONTRACT_DISPATCH, docNo)) {
      throw pageFail('ALREADY_EXISTS', `外发单 ${docNo} 已存在`, 409);
    }
    const doc: SubcontractDoc = {
      docNo, supplierCode, occurredOn,
      vehicleNo: str(b.vehicleNo), carrierCode: str(b.carrierCode),
      departmentCode: str(b.departmentCode), remark: str(b.remark),
      status: 'draft', version: '1', lines: buildLines(raw, 'lines'),
      stockEffect: b.stockEffect === true,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_SUBCONTRACT_DISPATCH, docNo, doc);
    return { docNo, kind: 'dispatch', status: 'draft', version: v, lineCount: doc.lines.length };
  });

  routes.set('POST subcontracts/dispatch/{}/confirm', async (input) => {
    const docNo = need(paramsOf(input)['0'], 'docNo');
    // 2026-12-05：采购行回写 + 在制结存扣减 + movement + 单据 CAS 四步互不原子，
    // 并发两次确认会重复扣减。整段放进同一事务。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<SubcontractDoc>(KIND_SUBCONTRACT_DISPATCH, docNo);
    if (!cur) throw pageFail('NOT_FOUND', `外发单 ${docNo} 不存在`, 404);
    if (cur.doc.status !== 'draft') throw pageFail('INVALID_TRANSITION', `当前 ${cur.doc.status}，不能确认`, 409);

    // 扣采购行收货数（老语义；实测 lenMulti 恒为 0 所以不做除法）
    const poEffects: Array<Record<string, unknown>> = [];
    for (const l of cur.doc.lines) {
      if (!l.poLineRef) continue;
      const after = await reversePurchaseQty(db, l.poLineRef.poNo, l.poLineRef.lineNo, l.qty, false);
      poEffects.push({ lineNo: l.lineNo, poLine: l.poLineRef.lineNo, receivedQty: after.receivedQty });
    }

    // 可选：外发材料扣在制结存（老系统不动库存）
    const tenant = currentTenantId();
    let mv = 0;
    if (cur.doc.stockEffect) {
      for (const l of cur.doc.lines) {
        const code = l.isMaterial ? (l.materialCode ?? '') : (l.productCode ?? '');
        const bkey = `${code}#${l.operationCode ?? 'WX'}#${cur.doc.departmentCode ?? 'default'}#${l.specNo ?? ''}`;
        await client.query(
          `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
           values ($1,'inventoryBalance',$2,
                   jsonb_build_object('quantity',$3::numeric,'wldm',$4::text,'gydm',$5::text,'bmdm',$6::text,'pmno',$7::text),
                   1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
           on conflict (tenant_id,kind,key) do update
              set doc = jsonb_set(records_data.doc,'{quantity}',
                    to_jsonb(coalesce((records_data.doc->>'quantity')::numeric,0) + $3::numeric)),
                  version = records_data.version + 1, updated_at = CURRENT_TIMESTAMP`,
          [tenant, bkey, -l.qty, code, l.operationCode ?? 'WX', cur.doc.departmentCode ?? 'default', l.specNo ?? '']);
        await store.insert('inventoryMovement', `${bkey}#${docNo}#${l.lineNo}`, {
          balanceKey: bkey, wldm: code, gydm: l.operationCode ?? 'WX',
          bmdm: cur.doc.departmentCode ?? 'default', pmno: l.specNo ?? '',
          quantity: l.qty, sign: -1, delta: -l.qty, reason: '委外外发',
          refKind: KIND_SUBCONTRACT_DISPATCH, refKey: docNo, refLine: l.lineNo, version: '1',
        });
        mv++;
      }
    }

    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<SubcontractDoc>(KIND_SUBCONTRACT_DISPATCH, docNo, cur.doc.version, (d) => ({
      ...d, status: 'confirmed', version: next,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'confirm', by: currentTenantId(),
        from: 'draft', to: 'confirmed', stockEffect: d.stockEffect,
      }],
    }));
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return { docNo, kind: 'dispatch', status: 'confirmed', version: Number(next), poEffects, inventoryMovements: mv };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if ((e as { code?: string }).code === 'RECORD_ALREADY_EXISTS') {
        throw pageFail('VERSION_CONFLICT', '外发单已被并发确认，请刷新后重试', 409);
      }
      throw e;
    } finally {
      client.release();
    }
  });

  // ── 收回 ──────────────────────────────────────────────────
  routes.set('POST subcontracts/receipt/draft', async (input) => {
    const b = bodyOf(input);
    const docNo = need(str(b.docNo), 'docNo');
    const supplierCode = need(str(b.supplierCode), 'supplierCode');
    const occurredOn = need(str(b.occurredOn), 'occurredOn');
    const raw = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (raw.length === 0) throw pageFail('EMPTY_LINES', '收回单至少一行', 400);
    const lines = buildLines(raw, 'lines');
    const store = storeOf();
    if (await store.has(KIND_SUBCONTRACT_RECEIPT, docNo)) {
      throw pageFail('ALREADY_EXISTS', `收回单 ${docNo} 已存在`, 409);
    }
    const doc: SubcontractDoc = {
      docNo, supplierCode, occurredOn,
      vehicleNo: str(b.vehicleNo), carrierCode: str(b.carrierCode),
      departmentCode: str(b.departmentCode), remark: str(b.remark),
      status: 'draft', version: '1', lines,
      stockEffect: b.stockEffect === true,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_SUBCONTRACT_RECEIPT, docNo, doc);
    return { docNo, kind: 'receipt', status: 'draft', version: v, lineCount: lines.length };
  });

  /**
   * 确认收回：校验「收回累计 ≤ 外发累计 + 允许损耗」（老系统没有这个约束）。
   * `dispatchNo` 指向外发单时可自动校验；`allowOverReceive` 放开。
   */
  routes.set('POST subcontracts/receipt/{}/confirm', async (input) => {
    const docNo = need(paramsOf(input)['0'], 'docNo');
    const b = bodyOf(input);
    const allowOver = b.allowOverReceive === true;
    // 2026-12-05：累计校验 + 在制结存回补 + movement + 单据 CAS，原无事务且补偿在前；
    // 并发两次确认会重复回补。整段放进同一事务（累计校验也在事务内，读到一致快照）。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db = client as unknown as Pool;
      const store = createJsonStore({ db, tenantId: currentTenantId(), now: () => new Date() });
      const cur = await store.get<SubcontractDoc>(KIND_SUBCONTRACT_RECEIPT, docNo);
    if (!cur) throw pageFail('NOT_FOUND', `收回单 ${docNo} 不存在`, 404);
    if (cur.doc.status !== 'draft') throw pageFail('INVALID_TRANSITION', `当前 ${cur.doc.status}，不能确认`, 409);

    // 累计校验：统计该供应商同一 productCode 已外发（confirmed）与已收回（confirmed）
    if (!allowOver) {
      for (const l of cur.doc.lines) {
        if (!l.productCode) continue;
        const sent = await client.query(
          `select coalesce(sum((line->>'qty')::numeric),0) s
             from records_data r, jsonb_array_elements(r.doc->'lines') line
            where r.tenant_id=$1 and r.kind=$2 and r.doc->>'supplierCode'=$3
              and r.doc->>'status'='confirmed'
              and line->>'productCode'=$4`,
          [currentTenantId(), KIND_SUBCONTRACT_DISPATCH, cur.doc.supplierCode, l.productCode]);
        const recv = await client.query(
          `select coalesce(sum((line->>'qty')::numeric),0) s
             from records_data r, jsonb_array_elements(r.doc->'lines') line
            where r.tenant_id=$1 and r.kind=$2 and r.doc->>'supplierCode'=$3
              and r.doc->>'status'='confirmed'
              and line->>'productCode'=$4`,
          [currentTenantId(), KIND_SUBCONTRACT_RECEIPT, cur.doc.supplierCode, l.productCode]);
        const sentQty = Number(sent.rows[0].s);
        const recvQty = Number(recv.rows[0].s);
        if (sentQty === 0) {
          throw pageFail('NO_DISPATCH',
            `行 ${l.lineNo} 产品 ${l.productCode} 没有已确认的外发记录，不能收回`, 409);
        }
        if (recvQty + l.qty > sentQty) {
          throw pageFail('OVER_RECEIPT',
            `行 ${l.lineNo} 收回超量：已外发 ${sentQty}，已收回 ${recvQty}，本次 ${l.qty}`, 409);
        }
      }
    }

    const tenant = currentTenantId();
    let mv = 0;
    if (cur.doc.stockEffect) {
      for (const l of cur.doc.lines) {
        const code = l.isMaterial ? (l.materialCode ?? '') : (l.productCode ?? '');
        // 报废收回不入库存（老 scrapFlag 语义）
        if (l.scrap) continue;
        const bkey = `${code}#${l.operationCode ?? 'WX'}#${cur.doc.departmentCode ?? 'default'}#${l.specNo ?? ''}`;
        await client.query(
          `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
           values ($1,'inventoryBalance',$2,
                   jsonb_build_object('quantity',$3::numeric,'wldm',$4::text,'gydm',$5::text,'bmdm',$6::text,'pmno',$7::text),
                   1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
           on conflict (tenant_id,kind,key) do update
              set doc = jsonb_set(records_data.doc,'{quantity}',
                    to_jsonb(coalesce((records_data.doc->>'quantity')::numeric,0) + $3::numeric)),
                  version = records_data.version + 1, updated_at = CURRENT_TIMESTAMP`,
          [tenant, bkey, l.qty, code, l.operationCode ?? 'WX', cur.doc.departmentCode ?? 'default', l.specNo ?? '']);
        await store.insert('inventoryMovement', `${bkey}#${docNo}#${l.lineNo}`, {
          balanceKey: bkey, wldm: code, gydm: l.operationCode ?? 'WX',
          bmdm: cur.doc.departmentCode ?? 'default', pmno: l.specNo ?? '',
          quantity: l.qty, sign: 1, delta: l.qty, reason: '委外收回',
          refKind: KIND_SUBCONTRACT_RECEIPT, refKey: docNo, refLine: l.lineNo, version: '1',
        });
        mv++;
      }
    }

    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<SubcontractDoc>(KIND_SUBCONTRACT_RECEIPT, docNo, cur.doc.version, (d) => ({
      ...d, status: 'confirmed', version: next,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'confirm', by: currentTenantId(),
        from: 'draft', to: 'confirmed', stockEffect: d.stockEffect,
        scrapLines: d.lines.filter((x) => x.scrap).length,
      }],
    }));
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return {
        docNo, kind: 'receipt', status: 'confirmed', version: Number(next), inventoryMovements: mv,
        scrapLines: cur.doc.lines.filter((x) => x.scrap).length,
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if ((e as { code?: string }).code === 'RECORD_ALREADY_EXISTS') {
        throw pageFail('VERSION_CONFLICT', '收回单已被并发确认，请刷新后重试', 409);
      }
      throw e;
    } finally {
      client.release();
    }
  });

  routes.set('GET subcontracts/dispatch/{}', async (input) => {
    const docNo = need(paramsOf(input)['0'], 'docNo');
    const cur = await storeOf().get<SubcontractDoc>(KIND_SUBCONTRACT_DISPATCH, docNo);
    if (!cur) throw pageFail('NOT_FOUND', `外发单 ${docNo} 不存在`, 404);
    return { item: cur.doc };
  });

  routes.set('GET subcontracts/receipt/{}', async (input) => {
    const docNo = need(paramsOf(input)['0'], 'docNo');
    const cur = await storeOf().get<SubcontractDoc>(KIND_SUBCONTRACT_RECEIPT, docNo);
    if (!cur) throw pageFail('NOT_FOUND', `收回单 ${docNo} 不存在`, 404);
    return { item: cur.doc };
  });

  return routes;
}
