/**
 * material-requirement.page.ts —— 物料需求申请（含审批，这是老系统**唯一审批真跑过**的模块）
 *
 * 语义来源：`edit_2025MaterilNeed`（137 行）+ `edit_MaterilNeed` / `edit_new_MaterilNeed` / `edit_2025MaterilNeed` 三代。
 *
 * 真实数据（决定了要不要做审批）：
 *   materialNeedCata    4,328 单 / materialNeedDetails 9,408 行
 *   **已审批 9,296 行（98.8%）**，批复数量 >0 的 9,295 行 → 审批流真的在跑
 *   iState 分布：05×9,018（正常已批）/ 03×226 / 02×136 / 01×**25（未审批，0 行有批复）** / 04×3
 *   `bindScsb`（绑生产设备）1,312 行在用；`bindWfddbh`（绑订单）只有 1 行 → 几乎没用
 *   `getedQuantity`（已领）非零 **0 行** → 领用核销从未发生（与出库模块的结论一致）
 *
 * 从老过程读出的语义：
 *   1. 单头 + 明细 + **三张关联表**（bindkhdd 绑订单 / bindScsb 绑设备 / mjNeedOtherWlxhs 其他型材号），
 *      del 时四张表全部 `cx = cx - 1 where cx > @cx` 级联重排 → 新系统用 lineNo 稳定值。
 *   2. `monthFlag` / `modalFlag` 参数在过程里被写入，但实测 **9,408 行全为 NULL** → 从未生效，不承接。
 *   3. 批复数量 **允许超过申请量**：实测 69/9,296 行批复 > 申请（0.7%），9,091 行相等，136 行少批
 *      → 新系统不硬拦，默认允许，可用 `strictQty` 强制。
 *
 * 老系统**没有**的能力（新系统新增，显式标注）：
 *   - 没有状态机（iState 是客户端直接写库，无过程约束）→ 新系统做 draft/submitted/approved/closed
 *   - 批复没有"批复人 + 时间"的结构化记录（只有 allowBuyPerson 文本 + bmAuditDate）
 *
 * 路由：
 *   POST /api/tnet/materials/requirements/draft    建需求单
 *   POST /api/tnet/materials/requirements/{}/submit 提交
 *   POST /api/tnet/materials/requirements/{}/approve 逐行批复
 *   POST /api/tnet/materials/requirements/{}/close  关闭
 *   GET  /api/tnet/materials/requirements/{}       查单
 *   GET  /api/tnet/materials/requirements          列表（?status=&page=&pageSize=）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface RequirementRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const MATERIAL_REQUIREMENT_PAGES: RequirementRouteDef[] = [
  { path: 'materials/requirements/draft', method: 'POST', kind: 'command' },
  { path: 'materials/requirements/{}/submit', method: 'POST', kind: 'command' },
  { path: 'materials/requirements/{}/approve', method: 'POST', kind: 'command' },
  { path: 'materials/requirements/{}/close', method: 'POST', kind: 'command' },
  { path: 'materials/requirements/{}', method: 'GET', kind: 'query' },
  { path: 'materials/requirements', method: 'GET', kind: 'query' },
];

export const KIND_MATERIAL_REQUIREMENT = 'materialRequirement';

export interface RequirementLine {
  lineNo: number;
  itemCode: string;
  qty: number;
  /** 需求原因（老 needReason，实测多为「日常消耗」这类文本） */
  reason?: string;
  /** 需求业务原因（老 needBusiReason） */
  businessReason?: string;
  needOn?: string;
  /** 绑生产设备（老 bindScsb，1,312 行在用） */
  equipmentCodes?: string[];
  /** 绑订单（老 bindWfddbh，实测仅 1 行） */
  orderRef?: { orderNo: string; lineNo: number };
  remark?: string;
  /** 批复 */
  approvedQty?: number;
  approvedVendor?: string;
  approvedBy?: string;
  approvedAt?: string;
  /** 已领（老 getedQuantity，实测全 0） */
  receivedQty?: number;
}

export interface RequirementDoc {
  requestNo: string;
  requestedOn: string;
  departmentCode?: string;
  requestedBy?: string;
  remark?: string;
  status: 'draft' | 'submitted' | 'approved' | 'closed';
  version: string;
  lines: RequirementLine[];
  /** 承接老 iState 原值（01 待批 / 02-05 已批，05 为正常态） */
  legacyState?: string;
  _history: Array<Record<string, unknown>>;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function queryOf(input: unknown): Record<string, string> {
  const i = input as { query?: Record<string, string> };
  return i?.query ?? {};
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

export function createMaterialRequirementHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  routes.set('POST materials/requirements/draft', async (input) => {
    const b = bodyOf(input);
    const requestNo = need(str(b.requestNo), 'requestNo');
    const requestedOn = need(str(b.requestedOn), 'requestedOn');
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '需求单至少一行', 400);

    const lines: RequirementLine[] = rawLines.map((r, idx) => {
      const itemCode = need(str(r.itemCode), `lines[${idx}].itemCode`);
      const qty = num(r.qty);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${idx}].qty 必须大于 0`, 400);
      const eqs = Array.isArray(r.equipmentCodes) ? (r.equipmentCodes as unknown[]).map((x) => String(x)) : undefined;
      const oref = r.orderRef as { orderNo?: string; lineNo?: number } | undefined;
      return {
        lineNo: idx + 1,
        itemCode, qty,
        reason: str(r.reason),
        businessReason: str(r.businessReason),
        needOn: str(r.needOn),
        equipmentCodes: eqs,
        orderRef: oref && oref.orderNo && typeof oref.lineNo === 'number'
          ? { orderNo: String(oref.orderNo), lineNo: oref.lineNo }
          : undefined,
        remark: str(r.remark),
        receivedQty: 0,
      };
    });

    const store = storeOf();
    if (await store.has(KIND_MATERIAL_REQUIREMENT, requestNo)) {
      throw pageFail('ALREADY_EXISTS', `需求单 ${requestNo} 已存在`, 409);
    }
    const doc: RequirementDoc = {
      requestNo, requestedOn,
      departmentCode: str(b.departmentCode),
      requestedBy: str(b.requestedBy) || currentTenantId(),
      remark: str(b.remark),
      status: 'draft', version: '1', lines, legacyState: '01',
      _history: [{ at: new Date().toISOString(), action: 'createDraft', by: currentTenantId() }],
    };
    const v = await store.insert(KIND_MATERIAL_REQUIREMENT, requestNo, doc);
    return { requestNo, status: 'draft', version: v, lineCount: lines.length };
  });

  routes.set('POST materials/requirements/{}/submit', async (input) => {
    const requestNo = need(paramsOf(input)['0'], 'requestNo');
    const store = storeOf();
    const cur = await store.get<RequirementDoc>(KIND_MATERIAL_REQUIREMENT, requestNo);
    if (!cur) throw pageFail('NOT_FOUND', `需求单 ${requestNo} 不存在`, 404);
    if (cur.doc.status !== 'draft') throw pageFail('INVALID_TRANSITION', `当前 ${cur.doc.status}，不能提交`, 409);
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<RequirementDoc>(KIND_MATERIAL_REQUIREMENT, requestNo, cur.doc.version, (d) => ({
      ...d, status: 'submitted', version: next,
      _history: [...d._history, { at: new Date().toISOString(), action: 'submit', by: currentTenantId(), from: 'draft', to: 'submitted' }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { requestNo, status: 'submitted', version: Number(next) };
  });

  /**
   * 逐行批复。`approvals: [{lineNo, approvedQty?, approvedVendor?}]`；
   * 不传 approvedQty 则默认批复全部（对齐实测 9,091/9,296 = 97.8% 全额批复）。
   * 超批默认允许（实测 69 行超批），`strictQty:true` 时拒绝。
   */
  routes.set('POST materials/requirements/{}/approve', async (input) => {
    const requestNo = need(paramsOf(input)['0'], 'requestNo');
    const b = bodyOf(input);
    const strict = b.strictQty === true;
    const approvals = Array.isArray(b.approvals) ? (b.approvals as Record<string, unknown>[]) : [];
    const store = storeOf();
    const cur = await store.get<RequirementDoc>(KIND_MATERIAL_REQUIREMENT, requestNo);
    if (!cur) throw pageFail('NOT_FOUND', `需求单 ${requestNo} 不存在`, 404);
    if (cur.doc.status !== 'submitted') {
      throw pageFail('INVALID_TRANSITION', `当前 ${cur.doc.status}，不能批复`, 409);
    }

    const byLine = new Map<number, Record<string, unknown>>();
    for (const a of approvals) byLine.set(num(a.lineNo), a);
    for (const a of approvals) {
      const ln = num(a.lineNo);
      if (!cur.doc.lines.some((l) => l.lineNo === ln)) {
        throw pageFail('LINE_NOT_FOUND', `需求单 ${requestNo} 无第 ${ln} 行`, 404);
      }
    }

    const at = new Date().toISOString();
    const results: Array<{ lineNo: number; approvedQty: number; over: boolean }> = [];
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<RequirementDoc>(KIND_MATERIAL_REQUIREMENT, requestNo, cur.doc.version, (d) => ({
      ...d,
      status: 'approved',
      legacyState: '05', // 承接老 iState 的正常已批态
      version: next,
      lines: d.lines.map((l) => {
        const a = byLine.get(l.lineNo);
        const q = a && a.approvedQty !== undefined ? num(a.approvedQty) : l.qty;
        if (q < 0) throw pageFail('INVALID_QTY', `第 ${l.lineNo} 行批复数量不能为负`, 400);
        const over = q > l.qty;
        if (over && strict) {
          throw pageFail('OVER_APPROVE', `第 ${l.lineNo} 行批复 ${q} 超过申请 ${l.qty}（strictQty 已开启）`, 409);
        }
        results.push({ lineNo: l.lineNo, approvedQty: q, over });
        return {
          ...l,
          approvedQty: q,
          approvedVendor: (a && str(a.approvedVendor)) ?? l.approvedVendor,
          approvedBy: currentTenantId(),
          approvedAt: at,
        };
      }),
      _history: [...d._history, {
        at, action: 'approve', by: currentTenantId(), from: 'submitted', to: 'approved',
        approvedLines: results.length, overLines: results.filter((r) => r.over).length,
      }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { requestNo, status: 'approved', version: Number(next), lines: results };
  });

  routes.set('POST materials/requirements/{}/close', async (input) => {
    const requestNo = need(paramsOf(input)['0'], 'requestNo');
    const store = storeOf();
    const cur = await store.get<RequirementDoc>(KIND_MATERIAL_REQUIREMENT, requestNo);
    if (!cur) throw pageFail('NOT_FOUND', `需求单 ${requestNo} 不存在`, 404);
    if (cur.doc.status === 'closed') throw pageFail('INVALID_TRANSITION', '已关闭', 409);
    const next = String(Number(cur.doc.version) + 1);
    const up = await store.patch<RequirementDoc>(KIND_MATERIAL_REQUIREMENT, requestNo, cur.doc.version, (d) => ({
      ...d, status: 'closed', version: next,
      _history: [...d._history, { at: new Date().toISOString(), action: 'close', by: currentTenantId(), from: d.status, to: 'closed' }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { requestNo, status: 'closed', version: Number(next) };
  });

  routes.set('GET materials/requirements/{}', async (input) => {
    const requestNo = need(paramsOf(input)['0'], 'requestNo');
    const store = storeOf();
    const cur = await store.get<RequirementDoc>(KIND_MATERIAL_REQUIREMENT, requestNo);
    if (!cur) throw pageFail('NOT_FOUND', `需求单 ${requestNo} 不存在`, 404);
    return { item: cur.doc };
  });

  routes.set('GET materials/requirements', async (input) => {
    const q = queryOf(input);
    const status = str(q.status);
    const page = Math.max(1, num(q.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(q.pageSize, 20)));
    const r = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2
          and ($3::text is null or doc->>'status' = $3)
        order by created_at desc
        limit $4 offset $5`,
      [currentTenantId(), KIND_MATERIAL_REQUIREMENT, status ?? null, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query(
      `select count(*)::int c from records_data
        where tenant_id=$1 and kind=$2 and ($3::text is null or doc->>'status' = $3)`,
      [currentTenantId(), KIND_MATERIAL_REQUIREMENT, status ?? null]);
    return {
      items: r.rows.map((x) => ({ key: x.key, requestNo: x.doc.requestNo, status: x.doc.status, lineCount: (x.doc.lines ?? []).length })),
      total: cnt.rows[0].c, page, pageSize,
    };
  });

  return routes;
}
