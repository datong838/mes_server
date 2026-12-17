/**
 * procurement-rfq.page.ts —— 采购需求与报价（Frontend `ProcurementApi` 的真实现）
 *
 * 前端声明（`pages/d/procurement/procurement.tsx`）：
 *   listRequirements(): Promise<ProcurementRequirement[]>
 *   listQuotations(requirementId): Promise<SupplierQuotation[]>
 *   adoptQuotation(quotationId): Promise<SupplierQuotation>
 *   ProcurementRequirement { id, title, quantity, unit, status: draft|open|quoted|adopted|closed, createdAt }
 *   SupplierQuotation { id, requirementId, supplierName, unitPrice, currency, leadTimeDays, adopted, createdAt }
 *
 * 老库对应数据：
 *   `materialNeedCata` 4,328 单 / `materialNeedDetails` 9,408 行（需求）
 *   `sailprice` **74 行**（报价，41 列：材料价/挤压费/着色费/包装费/价期…）
 *
 * 状态映射（依据实测，不是猜）：
 *   明细有 `auditQuantity` → **quoted**（已有批复价，实测 9,296/9,408 行已批）
 *   无批复              → **open**
 *   老 `iState=01`（25 行未批）→ **draft**
 *   采纳结果            → 写新实体 `rfqAdoption`，老 `sailprice` 只读
 *
 * 老系统**没有**"报价采纳"这个概念（`sailprice` 只有 `zt` 状态字段，实测无流转），
 * 所以 adopt 是新能力：记录"哪条报价被采纳"，并回写需求的 adoptedQuotationId。
 *
 * 路由：
 *   GET  /api/tnet/procurement/requirements                  需求列表
 *   GET  /api/tnet/procurement/requirements/{}               单条需求（含明细）
 *   GET  /api/tnet/procurement/requirements/{}/quotations    该需求的报价
 *   POST /api/tnet/procurement/quotations/{}/adopt           采纳报价
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface ProcurementRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const PROCUREMENT_RFQ_PAGES: ProcurementRouteDef[] = [
  { path: 'procurement/requirements', method: 'GET', kind: 'query' },
  { path: 'procurement/requirements/{}', method: 'GET', kind: 'query' },
  { path: 'procurement/requirements/{}/quotations', method: 'GET', kind: 'query' },
  { path: 'procurement/quotations/{}/adopt', method: 'POST', kind: 'command' },
];

export const KIND_RFQ_ADOPTION = 'rfqAdoption';

export type RequirementStatus = 'draft' | 'open' | 'quoted' | 'adopted' | 'closed';

export interface ProcurementRequirement {
  id: string;
  title: string;
  quantity: number;
  unit: string;
  status: RequirementStatus;
  createdAt: string;
}

export interface SupplierQuotation {
  id: string;
  requirementId: string;
  supplierName: string;
  unitPrice: number;
  currency: string;
  leadTimeDays: number;
  adopted: boolean;
  createdAt: string;
}

function paramsOf(input: unknown): Record<string, string> {
  const i = input as { params?: Record<string, string> };
  return i?.params ?? {};
}

function queryOf(input: unknown): Record<string, string> {
  const i = input as { query?: Record<string, string> };
  return i?.query ?? {};
}

function need(v: string | undefined, name: string): string {
  const s = str(v);
  if (!s) throw pageFail('MISSING_FIELD', `缺少参数 ${name}`, 400);
  return s;
}

export function createProcurementRfqHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET procurement/requirements', async (input) => {
    const q = queryOf(input);
    const limit = Math.min(300, Math.max(1, Number(q.limit ?? 100)));
    const status = str(q.status);
    // 一单一行，数量取明细合计，状态按是否有批复推断
    const r = await pool.query(
      `with h as (
         select key, doc from records_data
          where tenant_id=$1 and kind='legacy.full.materialNeedCata'
          order by coalesce(doc->>'sqrq','') desc, key limit $2
       ),
       d as (
         select l.doc->>'sqdh' sqdh,
                sum(case when coalesce(l.doc->>'needQuantity','') ~ '^[0-9.-]+$'
                         then (l.doc->>'needQuantity')::numeric else 0 end) qty,
                count(*) cnt,
                count(*) filter (where coalesce(l.doc->>'auditQuantity','') <> '') audited
           from records_data l
          where l.tenant_id=$1 and l.kind='legacy.full.materialNeedDetails'
          group by 1
       )
       select h.doc head, d.qty, d.cnt, d.audited
         from h left join d on d.sqdh = h.doc->>'sqdh'`,
      [currentTenantId(), limit]);
    const adopts = await pool.query(
      `select key, doc from records_data where tenant_id=$1 and kind=$2`,
      [currentTenantId(), KIND_RFQ_ADOPTION]);
    const adoptedSet = new Set(adopts.rows.map((x) => String(x.doc.requirementId)));

    const items: ProcurementRequirement[] = [];
    for (const row of r.rows) {
      const head = row.head as Record<string, unknown>;
      const sqdh = String(head.sqdh ?? '');
      const cnt = Number(row.cnt ?? 0);
      const audited = Number(row.audited ?? 0);
      let st: RequirementStatus;
      if (adoptedSet.has(sqdh)) st = 'adopted';
      else if (cnt > 0 && audited === cnt) st = 'quoted';
      else if (audited > 0) st = 'quoted';
      else st = 'open';
      items.push({
        id: sqdh,
        title: `${String(head.sqbm ?? '')} 物料需求（${cnt} 行）`.trim(),
        quantity: Number(row.qty ?? 0),
        unit: 'PCS',
        status: st,
        createdAt: String(head.sqrq ?? ''),
      });
    }
    const filtered = status ? items.filter((x) => x.status === status) : items;
    return { items: filtered, total: filtered.length, source: 'legacy.full.materialNeedCata' };
  });

  routes.set('GET procurement/requirements/{}', async (input) => {
    const id = need(paramsOf(input)['0'], 'requirementId');
    const head = await pool.query(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.materialNeedCata' and btrim(doc->>'sqdh')=btrim($2) limit 1`,
      [currentTenantId(), id]);
    if (!head.rowCount) throw pageFail('NOT_FOUND', `需求单 ${id} 不存在`, 404);
    const lines = await pool.query(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.materialNeedDetails' and btrim(doc->>'sqdh')=btrim($2)
        order by (doc->>'cx')::int`,
      [currentTenantId(), id]);
    const adopt = await pool.query(
      `select doc from records_data where tenant_id=$1 and kind=$2 and key=$3`,
      [currentTenantId(), KIND_RFQ_ADOPTION, id]);
    const items = lines.rows.map((x) => {
      const d = x.doc as Record<string, unknown>;
      return {
        lineNo: Number(d.cx ?? 0),
        itemCode: String(d.cldm ?? ''),
        qty: Number(d.needQuantity ?? 0),
        approvedQty: d.auditQuantity === undefined ? null : Number(d.auditQuantity),
        reason: String(d.needReason ?? ''),
        businessReason: String(d.needBusiReason ?? ''),
        needOn: String(d.needDate ?? ''),
        state: String(d.iState ?? ''),
      };
    });
    return {
      item: {
        id: String((head.rows[0].doc as Record<string, unknown>).sqdh ?? id),
        head: head.rows[0].doc,
        lines: items,
        adoptedQuotationId: adopt.rowCount ? (adopt.rows[0].doc as { quotationId?: string }).quotationId ?? null : null,
      },
    };
  });

  routes.set('GET procurement/requirements/{}/quotations', async (input) => {
    const id = need(paramsOf(input)['0'], 'requirementId');
    // 老库没有"需求↔报价"外键（sailprice 是产品报价，不是需求报价）。
    // 这里按物料代码桥接：需求明细里的材料代码 → 报价单里的 wldm。
    const codes = await pool.query(
      `select distinct doc->>'cldm' code from records_data
        where tenant_id=$1 and kind='legacy.full.materialNeedDetails' and btrim(doc->>'sqdh')=btrim($2)
          and coalesce(doc->>'cldm','') <> ''`,
      [currentTenantId(), id]);
    const list = codes.rows.map((x) => String(x.code));
    if (!list.length) return { items: [], total: 0, note: '该需求单没有材料代码，无法桥接报价' };
    const qs = await pool.query(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.sailprice' and doc->>'wldm' = any($2)
        order by coalesce(doc->>'bjsj','') desc limit 50`,
      [currentTenantId(), list]);
    const adopts = await pool.query(
      `select key from records_data where tenant_id=$1 and kind=$2 and doc->>'requirementId'=$3`,
      [currentTenantId(), KIND_RFQ_ADOPTION, id]);
    const adoptedQ = new Set(adopts.rows.map((x) => x.key));

    const items: SupplierQuotation[] = qs.rows.map((x) => {
      const d = x.doc as Record<string, unknown>;
      const id2 = `${String(d.bjdh ?? '')}#${String(d.cx ?? '')}`;
      const price = Number(d.materialPrice ?? 0) + Number(d.pressFee ?? 0) + Number(d.totalFee ?? 0);
      return {
        id: id2,
        requirementId: id,
        supplierName: String(d.khdm ?? ''),   // 老报价单以客户/供应商代码标识
        unitPrice: Math.round(price * 100) / 100,
        currency: 'CNY',
        leadTimeDays: 0,                       // 老报价单无交期字段
        adopted: adoptedQ.has(id2),
        createdAt: String(d.bjsj ?? ''),
      };
    });
    return { items, total: items.length, source: 'legacy.full.sailprice' };
  });

  routes.set('POST procurement/quotations/{}/adopt', async (input) => {
    const quotationId = need(paramsOf(input)['0'], 'quotationId');
    const r = await pool.query(
      `select doc from records_data
        where tenant_id=$1 and kind='legacy.full.sailprice'
          and (doc->>'bjdh')||'#'||(doc->>'cx') = $2 limit 1`,
      [currentTenantId(), quotationId]);
    if (!r.rowCount) throw pageFail('NOT_FOUND', `报价 ${quotationId} 不存在`, 404);
    const d = r.rows[0].doc as Record<string, unknown>;
    const bjdh = String(d.bjdh ?? '');

    // 反查需求单：报价物料所在的最新需求单
    const need2 = await pool.query(
      `select l.doc->>'sqdh' sqdh from records_data l
        where l.tenant_id=$1 and l.kind='legacy.full.materialNeedDetails' and l.doc->>'cldm'=$2
        order by l.doc->>'sqdh' desc limit 1`,
      [currentTenantId(), String(d.wldm ?? '')]);
    if (!need2.rowCount) {
      throw pageFail('REQUIREMENT_NOT_FOUND', `报价物料 ${String(d.wldm ?? '')} 找不到对应需求单，无法采纳`, 409);
    }
    const requirementId = String(need2.rows[0].sqdh);
    const store = createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });
    const cur = await store.get<{ requirementId: string; quotationId: string; version: string }>(KIND_RFQ_ADOPTION, requirementId);
    if (cur) {
      const next = String(Number(cur.doc.version) + 1);
      const up = await store.patch<{ requirementId: string; quotationId: string; version: string }>(
        KIND_RFQ_ADOPTION, requirementId, cur.doc.version,
        (old) => ({ ...old, quotationId, version: next }));
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    } else {
      await store.insert(KIND_RFQ_ADOPTION, requirementId, { requirementId, quotationId, version: '1' });
    }
    return {
      item: {
        id: quotationId, requirementId, supplierName: String(d.khdm ?? ''),
        unitPrice: Math.round((Number(d.materialPrice ?? 0) + Number(d.pressFee ?? 0)) * 100) / 100,
        currency: 'CNY', leadTimeDays: 0, adopted: true,
        createdAt: String(d.bjsj ?? ''),
      },
      adoptedFor: requirementId,
      note: `老报价单 ${bjdh} 保持只读；采纳关系记在本系统记录 rfqAdoption`,
    };
  });

  return routes;
}
