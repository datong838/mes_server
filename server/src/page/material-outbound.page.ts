/**
 * material-outbound.page.ts —— 材料出库单（草稿 → 确认 → 取消）
 *
 * 语义来源：`edit_clckdnr`（140 行）。真实数据：`clckdml` 8,482 单 / `clckdnr` 31,814 行。
 *
 * 从老过程读出的语义：
 *
 *   ✅ 真在用（已承接）
 *     - **单据唯一键是（出库单号, 出库部门）**：过程里所有条件都是
 *       `rtrim(ckdh)=@xckdh and rtrim(ckbmdm)=@xckbmdm`，即同一单号可拆多个部门分别出库。
 *       新系统 doc key = `单号@部门`，把这个复合键显式化（不再靠 rtrim 容错）。
 *     - **出库类型 cklx** 是真在用的字段：实测 01=8,454 / 03=18 / 02=8 / 06=2。
 *       字典（pubdmxx lb='cklx'）：01 生产领用 / 02 盘亏 / 03 报废 / 04 转卖 / 05 部门领用 / 06 部门调拨。
 *     - **退货用 returnFlag 符号翻转**（实测 2 单），不另开负数单。
 *     - 领用人、领用日期、材料批号、材料来源（clly）、行业工序（hygxdm）。
 *
 *   ❌ 死代码（实测证据，不承接）
 *     - 申请计划核销：`update materialNeedDetails set getedQuantity = isnull(getedQuantity,0)+@xsl*...`
 *       ——实测 `clckdnr` 31,814 行里 **带 sqdh 的 0 行**，`materialNeedDetails.getedQuantity`
 *       非零 **0 行 / 9,408** → 这条闭环从未跑起来。新系统保留 `requisitionRef` 字段，
 *       传了才核销（这是**新增能力**，不是老系统行为）。
 *     - 行号 `cx` 级联重排（`cx = cx - 1 where cx > @xcx`）：新系统用 lineNo 稳定值。
 *     - **出库不动任何库存**（全文没有 update 库存表）→ 默认 `stockEffect:false`。
 *
 * 路由：
 *   POST /api/tnet/materials/outbound/draft        建出库单草稿
 *   POST /api/tnet/materials/outbound/{}/confirm   确认出库（可选扣库存 / 核销申请）
 *   POST /api/tnet/materials/outbound/{}/cancel    取消（回补库存，不删记录）
 *   GET  /api/tnet/materials/outbound/{}           查出库单（key = 单号@部门）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface OutboundRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const MATERIAL_OUTBOUND_PAGES: OutboundRouteDef[] = [
  { path: 'materials/outbound/draft', method: 'POST', kind: 'command' },
  { path: 'materials/outbound/{}/confirm', method: 'POST', kind: 'command' },
  { path: 'materials/outbound/{}/cancel', method: 'POST', kind: 'command' },
  { path: 'materials/outbound/{}', method: 'GET', kind: 'query' },
];

export const KIND_MATERIAL_OUTBOUND = 'materialOutbound';

/** 出库类型字典（pubdmxx lb='cklx'，实测 4 种在用） */
export const OUTBOUND_KINDS: Record<string, string> = {
  '01': '生产领用',
  '02': '盘亏',
  '03': '报废',
  '04': '转卖',
  '05': '部门领用',
  '06': '部门调拨',
};

export interface OutboundLine {
  lineNo: number;
  itemCode: string;
  qty: number;
  uomQty?: number;
  unitWeightKg?: number;
  lotNo?: string;
  /** 领用人（老 lyrdm） */
  receiverCode?: string;
  /** 材料来源（老 clly）：01 自有 / 02 客户来料 等，原样承接 */
  materialSource?: string;
  /** 行业工序代码（老 hygxdm，如「素材打包」） */
  operationTypeCode?: string;
  /** 领用申请引用（老 sqdh+sqdcx；实测全空，属新增能力） */
  requisitionRef?: { requestNo: string; lineNo: number };
  remark?: string;
}

export interface OutboundDoc {
  outboundNo: string;
  departmentCode: string;
  /** doc 主键 = 单号@部门（承接老复合键） */
  key: string;
  issuedOn: string;
  outboundKind: string;
  receiverCode?: string;
  isReturn: boolean;
  status: 'draft' | 'confirmed' | 'cancelled';
  version: string;
  lines: OutboundLine[];
  stockEffect: boolean;
  inventoryMovementKeys?: string[];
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

/** 复合键：老系统 (ckdh, ckbmdm) 两列才能定位一张单 */
export function outboundKey(outboundNo: string, departmentCode: string): string {
  return `${outboundNo}@${departmentCode}`;
}

export function createMaterialOutboundHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  routes.set('POST materials/outbound/draft', async (input) => {
    const b = bodyOf(input);
    const outboundNo = need(str(b.outboundNo), 'outboundNo');
    const departmentCode = need(str(b.departmentCode), 'departmentCode');
    const issuedOn = need(str(b.issuedOn), 'issuedOn');
    const outboundKind = str(b.outboundKind) ?? '01';
    if (!OUTBOUND_KINDS[outboundKind]) {
      throw pageFail('INVALID_OUTBOUND_KIND',
        `出库类型非法：${outboundKind}。合法值：${Object.entries(OUTBOUND_KINDS).map(([k, v]) => `${k}=${v}`).join(' ')}`, 400);
    }
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '出库单至少一行', 400);

    const lines: OutboundLine[] = rawLines.map((r, idx) => {
      const itemCode = need(str(r.itemCode), `lines[${idx}].itemCode`);
      const qty = num(r.qty);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${idx}].qty 必须大于 0`, 400);
      const rq = r.requisitionRef as { requestNo?: string; lineNo?: number } | undefined;
      return {
        lineNo: idx + 1,
        itemCode,
        qty,
        uomQty: r.uomQty === undefined ? undefined : num(r.uomQty),
        unitWeightKg: r.unitWeightKg === undefined ? undefined : num(r.unitWeightKg),
        lotNo: str(r.lotNo),
        receiverCode: str(r.receiverCode) ?? str(b.receiverCode),
        materialSource: str(r.materialSource),
        operationTypeCode: str(r.operationTypeCode),
        requisitionRef: rq && rq.requestNo && typeof rq.lineNo === 'number'
          ? { requestNo: String(rq.requestNo), lineNo: rq.lineNo }
          : undefined,
        remark: str(r.remark),
      };
    });

    const key = outboundKey(outboundNo, departmentCode);
    const store = storeOf();
    if (await store.has(KIND_MATERIAL_OUTBOUND, key)) {
      throw pageFail('ALREADY_EXISTS', `出库单 ${key} 已存在（同一单号同一部门只允许一张）`, 409);
    }
    const doc: OutboundDoc = {
      outboundNo, departmentCode, key, issuedOn, outboundKind,
      receiverCode: str(b.receiverCode),
      isReturn: b.isReturn === true,
      status: 'draft', version: '1', lines,
      stockEffect: b.stockEffect === true,
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_MATERIAL_OUTBOUND, key, doc);
    return { key, outboundNo, departmentCode, status: 'draft', version: v, lineCount: lines.length, outboundKind };
  });

  routes.set('POST materials/outbound/{}/confirm', async (input) => {
    const key = need(paramsOf(input)['0'], 'outboundKey');
    const b = bodyOf(input);
    const store = storeOf();
    const cur = await store.get<OutboundDoc>(KIND_MATERIAL_OUTBOUND, key);
    if (!cur) throw pageFail('NOT_FOUND', `出库单 ${key} 不存在`, 404);
    if (cur.doc.status !== 'draft') {
      throw pageFail('INVALID_TRANSITION', `出库单 ${key} 当前 ${cur.doc.status}，不能确认`, 409);
    }
    const stockEffect = b.stockEffect === true || cur.doc.stockEffect;

    // 可选：扣物料库存（老系统出库不动库存，新增能力）。报废/盘亏方向同为负。
    const mvKeys: string[] = [];
    if (stockEffect) {
      const tenant = currentTenantId();
      for (const l of cur.doc.lines) {
        const sign = cur.doc.isReturn ? 1 : -1; // 出库扣减；退料回补
        // 与采购入库共用同一个 (物料, 仓库) 余额桶；部门只作成本归属写进 movement.bmdm
        const bkey = `${l.itemCode}#WH#default`;
        const check = await pool.query(
          `select coalesce((doc->>'quantity')::numeric,0) q from records_data
            where tenant_id=$1 and kind='inventoryBalance' and key=$2`,
          [tenant, bkey],
        );
        const onHand = Number(check.rows[0]?.q ?? 0);
        if (!cur.doc.isReturn && onHand + sign * l.qty < 0 && b.allowNegative !== true) {
          throw pageFail('INSUFFICIENT_STOCK',
            `行 ${l.lineNo} 库存不足：现有 ${onHand}，本次出 ${l.qty}（allowNegative 可放开）`, 409);
        }
        await pool.query(
          `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
           values ($1,'inventoryBalance',$2,
                   jsonb_build_object('quantity',$3::numeric,'wldm',$4::text,'gydm','领用','bmdm',$5::text,'pmno',''),
                   1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
           on conflict (tenant_id,kind,key) do update
              set doc = jsonb_set(records_data.doc,'{quantity}',
                    to_jsonb(coalesce((records_data.doc->>'quantity')::numeric,0) + $3::numeric)),
                  version = records_data.version + 1, updated_at = CURRENT_TIMESTAMP`,
          [tenant, bkey, sign * l.qty, l.itemCode, cur.doc.departmentCode],
        );
        const mvKey = `${bkey}#${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        await store.insert('inventoryMovement', mvKey, {
          balanceKey: bkey, wldm: l.itemCode, gydm: '领用', bmdm: cur.doc.departmentCode, pmno: '',
          quantity: l.qty, sign, delta: sign * l.qty,
          reason: `${OUTBOUND_KINDS[cur.doc.outboundKind] ?? cur.doc.outboundKind}${cur.doc.isReturn ? '（退料）' : ''}`,
          refKind: KIND_MATERIAL_OUTBOUND, refKey: key, version: '1',
        });
        mvKeys.push(mvKey);
      }
    }

    const nextVersion = String(Number(cur.doc.version) + 1);
    const up = await store.patch<OutboundDoc>(KIND_MATERIAL_OUTBOUND, key, cur.doc.version, (d) => ({
      ...d, status: 'confirmed', version: nextVersion, stockEffect,
      inventoryMovementKeys: mvKeys.length ? mvKeys : d.inventoryMovementKeys,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'confirm', by: currentTenantId(),
        from: 'draft', to: 'confirmed',
        note: `${OUTBOUND_KINDS[d.outboundKind] ?? d.outboundKind}｜${stockEffect ? '扣库存' : '不动库存（现有系统行为）'}`,
      }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return {
      key, status: 'confirmed', version: Number(nextVersion),
      outboundKind: cur.doc.outboundKind, inventoryMovements: mvKeys.length, stockEffect,
    };
  });

  routes.set('POST materials/outbound/{}/cancel', async (input) => {
    const key = need(paramsOf(input)['0'], 'outboundKey');
    // 2026-12-05 并发实测修复：取消 = 「回补库存 + 标记 movement + 单据转 cancelled」三步，
    // 原实现三步各自独立、且补偿在 CAS 之前。并发取消两次时，输掉 CAS 的那次
    // **已经回补了库存**（实测余额 100 → 110，多出 5），单据却仍是只有一次 cancelled。
    // 现在整段放进同一事务：任一步失败全部回滚，不会出现「库存改了、单据没改」。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const store = createJsonStore({
        db: client as unknown as Pool,
        tenantId: currentTenantId(),
        now: () => new Date(),
      });
      const cur = await store.get<OutboundDoc>(KIND_MATERIAL_OUTBOUND, key);
    if (!cur) throw pageFail('NOT_FOUND', `出库单 ${key} 不存在`, 404);
    if (cur.doc.status !== 'confirmed') {
      throw pageFail('INVALID_TRANSITION', `出库单 ${key} 当前 ${cur.doc.status}，只能取消已确认的单`, 409);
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
    const up = await store.patch<OutboundDoc>(KIND_MATERIAL_OUTBOUND, key, cur.doc.version, (d) => ({
      ...d, status: 'cancelled', version: nextVersion,
      _history: [...(d._history ?? []), {
        at: new Date().toISOString(), action: 'cancel', by: currentTenantId(), from: 'confirmed', to: 'cancelled',
      }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      await client.query('COMMIT');
      return { key, status: 'cancelled', version: Number(nextVersion) };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  routes.set('GET materials/outbound/{}', async (input) => {
    const key = need(paramsOf(input)['0'], 'outboundKey');
    const store = storeOf();
    const cur = await store.get<OutboundDoc>(KIND_MATERIAL_OUTBOUND, key);
    if (!cur) throw pageFail('NOT_FOUND', `出库单 ${key} 不存在`, 404);
    return { item: cur.doc };
  });

  return routes;
}
