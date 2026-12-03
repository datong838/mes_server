/**
 * procurement-flow.page.ts —— 采购链路（请购 → 采购单 → 行报价采纳 → 收货旅程 → 报价评审）
 *
 * 覆盖前端已声明的 10 个方法（第 5 步 194 分级「可做（采购 17,680 行）」那一组）：
 *   PurchaseRequestApi.list / create（+ Service.submit）
 *   PurchaseTableApi.listPurchaseLines / adoptSupplierQuotation
 *   PurchaseJourneyApi.list
 *   QuoteReviewApi.getQuoteReview / submitReview
 *
 * 与已有 `procurement-rfq.page.ts` 的分工（不重叠）：
 *   · procurement-rfq = 需求目录（materialNeedCata）与其报价（sailprice）的"询价"视角
 *   · 本模块         = 已落采购单（cljhcgdml/cljhcgdnr）的"执行"视角 + 报价单评审
 *
 * 真实数据口径（实测）：
 *   · `cljhcgdml` 4,069 单，`cljhcgdnr` 9,209 行；`cgzt` 实测**全部 '01'**（从未流转）
 *     → 所以采购单状态没有可信老值，列表一律返回 `statusRaw`，`status` 只做"收货进度"派生：
 *       收货 0 → ordered；0<收货<订单 → partial；收满 → received
 *   · `shsl` 是累计收货（老 `edit_new_clrkd` 回写），`sjcgsl` 实测全 null（真实采购量列未用）
 *   · 老库**无独立请购单表**：请购单直接就是采购单（materialNeedCata 是需求目录，不是请购单）
 *     → create 写新 kind `purchaseRequest`，并带 `_legacyRef` 说明来源；这是新增能力
 *   · `sailprice` 74 行有真实审核痕迹（auditDate/auditPerson/auditInfo）→ 报价评审读它，
 *     评审结论写新 kind `quoteReview`（老库无评审流转表）
 *
 * 路由：
 *   GET  procurement/requests                     请购单列表（= 真实采购单头 + 行汇总）
 *   POST procurement/requests/draft               建请购单（新实体）
 *   POST procurement/requests/{}/submit           提交
 *   GET  procurement/lines                        采购行（真实 cljhcgdnr）
 *   POST procurement/lines/{}/adopt-quotation     采纳供应商报价（新实体）
 *   GET  procurement/journeys                     采购旅程（采购单 → 收货进度）
 *   GET  procurement/quotes/{}                    报价单详情（真实 sailprice）
 *   POST procurement/quotes/{}/review             报价评审（写新实体）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface ProcFlowRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const PROCUREMENT_FLOW_PAGES: ProcFlowRouteDef[] = [
  { path: 'procurement/requests', method: 'GET', kind: 'query' },
  { path: 'procurement/requests/draft', method: 'POST', kind: 'command' },
  { path: 'procurement/requests/{}/submit', method: 'POST', kind: 'command' },
  { path: 'procurement/lines', method: 'GET', kind: 'query' },
  { path: 'procurement/lines/{}/adopt-quotation', method: 'POST', kind: 'command' },
  { path: 'procurement/journeys', method: 'GET', kind: 'query' },
  { path: 'procurement/quotes/{}', method: 'GET', kind: 'query' },
  { path: 'procurement/quotes/{}/review', method: 'POST', kind: 'command' },
];

export const KIND_PURCHASE_REQUEST = 'purchaseRequest';
export const KIND_LINE_QUOTATION = 'purchaseLineQuotation';
export const KIND_QUOTE_REVIEW = 'quoteReview';

const PO_HEAD = 'cljhcgdml';
const PO_LINE = 'cljhcgdnr';
const QUOTE = 'sailprice';

interface PoHead {
  _key: string;
  cgdh?: string;
  cgzt?: string;
  zdr?: string;
  zdrq?: string;
  cgzje?: string | number;
  ycgje?: string | number;
  bz?: string;
}

interface PoLine {
  cgdh?: string;
  cx?: string | number;
  cldm?: string;
  wlgg?: string;
  cgsl?: string | number;
  shsl?: string | number;
  cgxj?: string | number;
  jldw?: string;
  khdm?: string;
  cgqx?: string;
  gydm?: string;
  priceType?: string | number;
  sqdh?: string;
  materialFlag?: string | number;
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

/** 批量取采购行：一次 SQL 按单号数组取，避免每条单头再查一次（N+1）。 */
async function linesOfOrders(pool: Pool, orderNos: string[]): Promise<Map<string, PoLine[]>> {
  const map = new Map<string, PoLine[]>();
  if (orderNos.length === 0) return map;
  const r = await pool.query<{ doc: PoLine }>(
    `select doc from records_data
      where tenant_id=$1 and kind=$2 and btrim(doc->>'cgdh') = any($3::text[])
      order by doc->>'cgdh', (doc->>'cx')::int nulls last`,
    [currentTenantId(), 'legacy.full.' + PO_LINE, orderNos],
  );
  for (const row of r.rows) {
    const k = String(row.doc.cgdh ?? '').trim();
    const arr = map.get(k) ?? [];
    arr.push(row.doc);
    map.set(k, arr);
  }
  return map;
}

/** 采购行收货进度 → 业务状态（只用真实数字，不猜 cgzt 语义）。 */
function receiveStatus(lines: PoLine[]): 'ordered' | 'partial' | 'received' {
  let ordered = 0;
  let received = 0;
  for (const l of lines) {
    ordered += n(l.cgsl);
    received += n(l.shsl);
  }
  if (ordered <= 0) return 'ordered';
  if (received <= 0) return 'ordered';
  return received >= ordered ? 'received' : 'partial';
}

export function createProcurementFlowHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 请购单列表 = 真实采购单头 + 行汇总 ────────────────────────
  routes.set('GET procurement/requests', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const pageRows = await readLegacyPage<PoHead>(pool, {
      table: PO_HEAD,
      keyword: { fields: ['cgdh', 'zdr', 'bz'], value: str(query?.keyword) },
      orderBy: { field: 'cgdh', dir: 'desc' },
      page,
      pageSize,
    });
    const lines = await linesOfOrders(pool, pageRows.items.map((h) => String(h.cgdh ?? h._key).trim()));
    const items = pageRows.items.map((h) => {
      const no = String(h.cgdh ?? h._key).trim();
      const ls = lines.get(no) ?? [];
      const status = receiveStatus(ls);
      return {
        id: no,
        requestNo: no,
        title: `${no}（${ls.length} 行）`,
        applicant: String(h.zdr ?? ''),
        department: String(ls[0]?.gydm ?? ''),
        statusRaw: String(h.cgzt ?? ''),
        status: status === 'received' ? 'APPROVED' : status === 'partial' ? 'SUBMITTED' : 'DRAFT',
        createdAt: String(h.zdrq ?? ''),
        amount: n(h.cgzje),
        lines: ls.map((l, i) => ({
          id: `${no}-${String(l.cx ?? i + 1)}`,
          materialCode: String(l.cldm ?? ''),
          materialName: String(l.wlgg ?? ''),
          quantity: n(l.cgsl),
          receivedQty: n(l.shsl),
          unit: String(l.jldw ?? ''),
          unitPrice: n(l.cgxj),
          remark: String(l.sqdh ?? ''),
        })),
      };
    });
    return { items, total: pageRows.total, page, pageSize, source: 'legacy.full.cljhcgdml' };
  });

  routes.set('POST procurement/requests/draft', async (input) => {
    const b = bodyOf(input);
    const title = need(str(b.title), 'title');
    const department = need(str(b.department), 'department');
    const applicant = str(b.applicant) ?? currentTenantId();
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('INVALID_LINES', '请购单至少一行', 400);
    const lines = rawLines.map((l, i) => {
      const materialCode = need(str(l.materialCode), `lines[${i}].materialCode`);
      const quantity = n(l.quantity);
      if (quantity <= 0) throw pageFail('INVALID_LINES', `lines[${i}].quantity 必须 > 0`, 400);
      return {
        lineNo: i + 1,
        materialCode,
        materialName: str(l.materialName) ?? '',
        quantity,
        unit: str(l.unit) ?? '',
        unitPrice: n(l.unitPrice),
        remark: str(l.remark) ?? '',
      };
    });
    const requestNo = str(b.requestNo) ?? `PR-${Date.now()}`;
    const store = storeOf();
    if (await store.has(KIND_PURCHASE_REQUEST, requestNo)) {
      throw pageFail('ALREADY_EXISTS', `请购单 ${requestNo} 已存在`, 409);
    }
    const doc = {
      requestNo, title, applicant, department,
      status: 'DRAFT', lines, version: '1',
      createdAt: new Date().toISOString(),
      _history: [{ at: new Date().toISOString(), action: 'create', by: applicant }],
    };
    await store.insert(KIND_PURCHASE_REQUEST, requestNo, doc);
    return { ...doc, id: requestNo };
  });

  routes.set('POST procurement/requests/{}/submit', async (input) => {
    const id = need(paramsOf(input)['0'], 'requestNo');
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_PURCHASE_REQUEST, id);
    if (!cur) throw pageFail('NOT_FOUND', `请购单 ${id} 不存在`, 404);
    if (cur.doc.status === 'SUBMITTED' || cur.doc.status === 'APPROVED') {
      return { id, status: cur.doc.status, replayed: true };
    }
    if (cur.doc.status !== 'DRAFT') {
      throw pageFail('INVALID_TRANSITION', `请购单 ${id} 当前 ${String(cur.doc.status)}，不能提交`, 409);
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_PURCHASE_REQUEST, id, String(cur.doc.version ?? 1), (d) => ({
      ...d, status: 'SUBMITTED', version: next,
      _history: [...((d._history as unknown[]) ?? []), { at: new Date().toISOString(), action: 'submit', by: currentTenantId() }],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { id, status: 'SUBMITTED', version: Number(next) };
  });

  // ── 采购行表格（真实 cljhcgdnr）──────────────────────────────
  routes.set('GET procurement/lines', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<PoLine>(pool, {
      table: PO_LINE,
      filters: [
        { field: 'cgdh', value: str(query?.cgdh) },
        { field: 'cldm', value: str(query?.cldm) },
        { field: 'khdm', value: str(query?.khdm) },
      ],
      allowedFields: ['cgdh', 'cldm', 'khdm', 'gydm', 'cgzt'] as const,
      keyword: { fields: ['cgdh', 'cldm', 'wlgg'], value: str(query?.keyword) },
      orderBy: { field: 'cgdh', dir: 'desc' },
      page,
      pageSize,
    });
    const store = storeOf();
    const adopted = await store.list<Record<string, unknown>>(KIND_LINE_QUOTATION, { limit: 5000 });
    const adoptedMap = new Map(adopted.map((x) => [x.key, x.doc]));
    const items = r.items.map((l) => {
      const lineId = `${String(l.cgdh ?? '').trim()}-${String(l.cx ?? '')}`;
      const ad = adoptedMap.get(lineId);
      return {
        id: lineId,
        sku: String(l.cldm ?? ''),
        name: String(l.wlgg ?? ''),
        quantity: n(l.cgsl),
        receivedQty: n(l.shsl),
        unitPrice: n(l.cgxj),
        supplier: ad ? String((ad as { supplier?: string }).supplier ?? '') : String(l.khdm ?? ''),
        status: ad ? 'adopted' : n(l.cgxj) > 0 ? 'quoted' : 'draft',
        orderNo: String(l.cgdh ?? '').trim(),
        lineNo: n(l.cx),
        unit: String(l.jldw ?? ''),
        needOn: String(l.cgqx ?? ''),
      };
    });
    return { items, total: r.total, page, pageSize };
  });

  routes.set('POST procurement/lines/{}/adopt-quotation', async (input) => {
    const lineId = need(paramsOf(input)['0'], 'lineId');
    const b = bodyOf(input);
    const supplier = need(str(b.supplier), 'supplier');
    const [orderNo, lineNoRaw] = lineId.split('-');
    if (!orderNo) throw pageFail('INVALID_ID', `lineId 形状应为 <采购单号>-<行号>：${lineId}`, 400);
    // 采购行必须真实存在（防止采纳一条不存在的行）
    const hit = await pool.query<{ doc: PoLine }>(
      `select doc from records_data
        where tenant_id=$1 and kind=$2 and btrim(doc->>'cgdh')=$3 and (doc->>'cx')=$4 limit 1`,
      [currentTenantId(), 'legacy.full.' + PO_LINE, orderNo, String(n(lineNoRaw))]);
    if (!hit.rowCount) throw pageFail('LINE_NOT_FOUND', `采购行不存在：${lineId}`, 404);
    const line = hit.rows[0].doc;
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_LINE_QUOTATION, lineId);
    if (existing && String(existing.doc.supplier) === supplier) {
      return { ...existing.doc, id: lineId, replayed: true };
    }
    const doc = {
      lineId, orderNo, lineNo: n(line.cx), supplier,
      unitPrice: n(b.unitPrice, n(line.cgxj)),
      currency: str(b.currency) ?? 'CNY',
      leadTimeDays: n(b.leadTimeDays, 0),
      adoptedAt: new Date().toISOString(),
      adoptedBy: currentTenantId(),
      version: '1',
      _legacyRef: { kind: 'legacy.full.' + PO_LINE, key: `${orderNo}-${String(line.cx)}` },
    };
    if (existing) {
      const next = String(Number(existing.doc.version ?? 1) + 1);
      const up = await store.patch<Record<string, unknown>>(KIND_LINE_QUOTATION, lineId, String(existing.doc.version ?? 1), () => ({ ...doc, version: next }));
      if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
      return { ...up, id: lineId, replayed: false };
    }
    await store.insert(KIND_LINE_QUOTATION, lineId, doc);
    return { ...doc, id: lineId, replayed: false };
  });

  // ── 采购旅程：单头 → 行 → 收货进度 ───────────────────────────
  routes.set('GET procurement/journeys', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const statusFilter = str(query?.status);
    const heads = await readLegacyPage<PoHead>(pool, {
      table: PO_HEAD,
      keyword: { fields: ['cgdh', 'zdr'], value: str(query?.keyword) },
      orderBy: { field: 'cgdh', dir: 'desc' },
      page,
      pageSize,
    });
    const lines = await linesOfOrders(pool, heads.items.map((h) => String(h.cgdh ?? h._key).trim()));
    // 供应商名与材料名都要查主数据：采购行上的 khdm 是供应商代码（khjc/khqc 覆盖 572/572），
    // 材料行只有规格 wlgg，名称在 pubclxx.clmc。
    const tenantId = currentTenantId();
    const partnerR = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'khdm','') code,
              coalesce(nullif(doc->>'khjc',''), doc->>'khqc', '') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const partnerName = new Map(partnerR.rows.map((x) => [x.code, x.name]));
    const matR = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'cldm','') code, coalesce(doc->>'clmc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubclxx'`, [tenantId]);
    const matName = new Map(matR.rows.map((x) => [x.code, x.name]));
    const items = heads.items.map((h) => {
      const no = String(h.cgdh ?? h._key).trim();
      const ls = lines.get(no) ?? [];
      let ordered = 0;
      let received = 0;
      let amount = 0;
      for (const l of ls) {
        ordered += n(l.cgsl);
        received += n(l.shsl);
        amount += n(l.cgsl) * n(l.cgxj);
      }
      const status = receiveStatus(ls);
      const earliestNeed = ls.map((l) => String(l.cgqx ?? '')).filter(Boolean).sort()[0] ?? '';
      const supplierCode = String(ls[0]?.khdm ?? '');
      const firstMaterial = String(ls[0]?.cldm ?? '');
      return {
        id: no,
        quoteId: String(ls[0]?.sqdh ?? ''),
        supplierCode,
        // 原来这里直接放代码（页面上"供应商"列显示 XD033 这种）
        supplierName: partnerName.get(supplierCode) ?? '',
        materialCode: firstMaterial,
        // 原来放的是规格 wlgg；名称要查 pubclxx.clmc，规格单列
        materialName:
          ls.length === 1
            ? matName.get(firstMaterial) || String(ls[0]?.wlgg ?? '')
            : `${ls.length} 行物料`,
        materialSpec: ls.length === 1 ? String(ls[0]?.wlgg ?? '') : '',
        lineCount: ls.length,
        quantity: ordered,
        receivedQuantity: received,
        unit: String(ls[0]?.jldw ?? ''),
        amount: Math.round(amount * 100) / 100,
        status: status === 'received' ? 'delivered' : status === 'partial' ? 'partial' : 'ordered',
        expectedArrivalDate: earliestNeed,
        // 老库入库单 clrkdml 没有采购单号字段，到货日期无法回指到具体采购单。
        // 原来拿采购单的制单日期 h.zdrq 冒充到货日期（页面上显示"已到货 2026-11-25"），
        // 那是编数：制单日期是"什么时候下的单"。故一律置空，由页面显示"到货日期不可考"。
        actualArrivalDate: null,
        arrivalDateUnavailable: status === 'received',
        updatedAt: String(h.zdrq ?? ''),
        statusRaw: String(h.cgzt ?? ''),
      };
    }).filter((x) => (statusFilter ? x.status === statusFilter : true));
    return {
      items, total: heads.total, page, pageSize,
      note: '供应商名取 pubkhxx（khdm→khjc/khqc），材料名取 pubclxx.clmc（规格另列）。'
        + '到货日期不提供：入库单 clrkdml 无采购单号字段，无法回指到具体采购单，'
        + '原来显示的"到货日期"其实是采购单制单日期。',
    };
  });

  // ── 报价单详情（真实 sailprice，74 行）──────────────────────
  routes.set('GET procurement/quotes/{}', async (input) => {
    const quoteId = need(paramsOf(input)['0'], 'quoteId');
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and (doc->>'bjdh'=$3 or key=$3) limit 1`,
      [currentTenantId(), 'legacy.full.' + QUOTE, quoteId]);
    if (!r.rowCount) throw pageFail('NOT_FOUND', `报价单 ${quoteId} 不存在`, 404);
    const q = r.rows[0].doc;
    const store = storeOf();
    const reviewed = await store.get<Record<string, unknown>>(KIND_QUOTE_REVIEW, quoteId);
    const reviewComments = reviewed
      ? ((reviewed.doc.comments as Array<Record<string, unknown>>) ?? [])
      : [];
    return {
      quoteId,
      title: `${String(q.mz ?? '')} ${String(q.pmno ?? '')}`.trim() || quoteId,
      status: reviewed ? String(reviewed.doc.status ?? 'pending_review') : 'pending_review',
      currency: 'CNY',
      totalAmount: n(q.totalFee),
      items: [{
        id: `${quoteId}-1`,
        name: String(q.mz ?? q.pmno ?? ''),
        quantity: n(q.bjcz, 1),
        unitPrice: n(q.materialPrice),
        amount: n(q.totalFee),
      }],
      comments: reviewComments,
      auditInfo: {
        auditDate: q.auditDate ?? null,
        auditPerson: q.auditPerson ?? null,
        auditInfo: q.auditInfo ?? null,
        priceType: q.priceType ?? null,
      },
      updatedAt: String(q.auditDate ?? ''),
      _legacyRef: { kind: 'legacy.full.' + QUOTE, key: r.rows[0].key },
    };
  });

  routes.set('POST procurement/quotes/{}/review', async (input) => {
    const quoteId = need(paramsOf(input)['0'], 'quoteId');
    const b = bodyOf(input);
    const decision = need(str(b.decision), 'decision');
    if (decision !== 'approve' && decision !== 'reject') {
      throw pageFail('INVALID_DECISION', 'decision 只能是 approve / reject', 400);
    }
    const comment = need(str(b.comment), 'comment');
    // 报价单必须真实存在
    const hit = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind=$2 and (doc->>'bjdh'=$3 or key=$3) limit 1`,
      [currentTenantId(), 'legacy.full.' + QUOTE, quoteId]);
    if (!hit.rowCount) throw pageFail('NOT_FOUND', `报价单 ${quoteId} 不存在`, 404);
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_QUOTE_REVIEW, quoteId);
    const commentRec = { decision, comment, at: new Date().toISOString(), by: currentTenantId() };
    if (!cur) {
      const doc = {
        quoteId,
        status: decision === 'approve' ? 'approved' : 'rejected',
        comments: [commentRec],
        version: '1',
        _legacyRef: { kind: 'legacy.full.' + QUOTE, key: hit.rows[0].key },
      };
      await store.insert(KIND_QUOTE_REVIEW, quoteId, doc);
      return { ...doc };
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_QUOTE_REVIEW, quoteId, String(cur.doc.version ?? 1), (d) => ({
      ...d,
      status: decision === 'approve' ? 'approved' : 'rejected',
      version: next,
      comments: [...((d.comments as unknown[]) ?? []), commentRec],
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { ...up };
  });

  return routes;
}
