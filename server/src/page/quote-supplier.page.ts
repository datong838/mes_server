/**
 * quote-supplier.page.ts —— 报价 / 供应商 / 物料 / 基础资料 共 22 条路径
 *
 * 覆盖：
 *   quotation(GET) / quotation/submit / quotation/tax-comparison / quote/adoption / customer-quotes
 *   suppliers / supplier-reviews / supplier-comparison
 *   material-selections / material-stats
 *   spec-entry / cutting-plans/preview / engineering/bomRevision/get
 *   work-orders / work-reports
 *   job-system / factories / factories/review
 *   customer-credit / customer-credit/review / customer-engineering / customer-engineering/list
 *   dispatch-commitments
 *
 * ## 真实数据（实测）
 *   `sailprice` 74 行：bjdh 报价单号 / wldm 物料 / bjcz 表面材质（非价格！）/ taxFlag 含税
 *                      / totalFee 总费用→加工价 / materialPrice / pressFee / colorFee 等分项
 *                      / prStartDate 价期起 / auditDate / zt 状态
 *   `cljhcgdnr` 9,209 行：khdm 供应商 / cldm 物料 / cgxj 单价 → 供应商比价的真实来源
 *   `pubclxx` 4,926 行：材料主数据
 *   `sys_power` 214 行：岗位/权限体系（job-system 用）
 *   `pubbmxx` 26 行：部门（factories 用）
 *   `pubkhxx` 572 行：xyed 信用额度（customer-credit 用）
 *   `produceFinishDetails` 307,199 行：工单/报工（work-orders / work-reports 用）
 *
 * ## 三条不猜
 *   ① `sailprice.zt` 值域无字典 → 原样 `statusRaw`
 *   ② `taxFlag` 只有 0/1 两态，但库里没有税率表 → 税额对比只用 taxFlag 分组，不算税率
 *   ③ 供应商没有独立主数据表，从 `cljhcgdnr.khdm` + `pubkhxx` 名称拼，缺名称的标 `nameMissing`
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { materialInfoMap } from './material-names.js';
import { createJsonStore } from '../db/json-store.js';

export interface QuoteSupplierRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const QUOTE_SUPPLIER_PAGES: QuoteSupplierRouteDef[] = [
  { path: 'quotation', method: 'GET', kind: 'query' },
  { path: 'quotation/lines', method: 'GET', kind: 'query' },
  { path: 'quotation/submit', method: 'POST', kind: 'command' },
  { path: 'quotation/tax-comparison', method: 'GET', kind: 'query' },
  { path: 'quote/adoption', method: 'POST', kind: 'command' },
  { path: 'customer-quotes', method: 'GET', kind: 'query' },
  { path: 'suppliers', method: 'GET', kind: 'query' },
  { path: 'supplier-reviews', method: 'POST', kind: 'command' },
  { path: 'supplier-comparison', method: 'GET', kind: 'query' },
  { path: 'material-selections', method: 'GET', kind: 'query' },
  { path: 'material-stats', method: 'GET', kind: 'query' },
  { path: 'spec-entry', method: 'GET', kind: 'query' },
  { path: 'spec-entry', method: 'POST', kind: 'command' },
  { path: 'cutting-plans/preview', method: 'POST', kind: 'command' },
  { path: 'engineering/bomRevision/get', method: 'GET', kind: 'query' },
  { path: 'work-orders', method: 'GET', kind: 'query' },
  { path: 'work-reports', method: 'POST', kind: 'command' },
  { path: 'job-system', method: 'GET', kind: 'query' },
  { path: 'factories', method: 'GET', kind: 'query' },
  { path: 'factories/review', method: 'POST', kind: 'command' },
  { path: 'customer-credit', method: 'GET', kind: 'query' },
  { path: 'customer-credit/review', method: 'POST', kind: 'command' },
  { path: 'customer-engineering', method: 'GET', kind: 'query' },
  { path: 'customer-engineering/list', method: 'GET', kind: 'query' },
  { path: 'dispatch-commitments', method: 'GET', kind: 'query' },
];

export const KIND_QUOTATION = 'quotationSheet';
export const KIND_SUPPLIER_REVIEW = 'supplierReview';
export const KIND_FACTORY_REVIEW = 'factoryReview';
export const KIND_CREDIT_REVIEW = 'customerCreditReview';

function n(v: unknown, def = 0): number {
  if (v === undefined || v === null || v === '') return def;
  const x = Number(v);
  return Number.isFinite(x) ? x : def;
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

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createQuoteSupplierHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 报价单列表（sailprice 74 行）─────────────────────────
  /**
   * 报价单台账（quotation）
   *
   * 2026-12-04 修正四处错位。原实现把 sailprice 的每一行当成一张"报价单"返回，
   * 于是 74 行明细被报成 74 张单（真实只有 13 张），且行内字段全错：
   *   · `name` 填的是 `mz`（膜厚 0.1535）—— 那不是名称；
   *   · `qty` 填的是 `bjcz`（表面材质 6063）—— **把材质当成了数量**；
   *   · `unitPrice` 填的是 `materialPrice`（74 行全 0）；
   *   · `status` 用 auditDate 有没有值去推 AUDITED/DRAFT，没用 `zt` 原值。
   *
   * 真实结构：`sailprice` 一行 = 一条报价明细；单头（客户/报价时间/状态/审核）在其上重复。
   * 所以列表按 `bjdh` 聚合成 13 张单，明细另开一个端点。
   *
   * 明细里有两条别处看不到的信息：
   *   `gyDetails` 工艺路线（铝挤→时效→精切→冲压→抛光→校直→检验→包装→入库），27/74 有值；
   *   `bz` 议价备注（"2026年2月订单上涨10%" / "普兴顺嫌贵，低于9元不做"），51/74 有值。
   */
  routes.set('GET quotation', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    const customerCode = str(query?.customerCode)?.trim() ?? '';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;
    const cust = customerCode || null;

    const base = `
      with q as (
        select btrim(coalesce(doc->>'bjdh','')) no,
               coalesce(doc->>'khdm','') customer_code,
               left(coalesce(doc->>'bjsj',''),10) quoted_on,
               coalesce(doc->>'zt','') status_raw,
               coalesce(doc->>'makePerson','') maker,
               coalesce(doc->>'auditPerson','') auditor,
               left(coalesce(doc->>'auditDate',''),10) audited_on,
               coalesce(doc->>'wldm','') material_code,
               coalesce(doc->>'pmno','') mold_no,
               coalesce(doc->>'bjcz','') surface,
               coalesce(doc->>'iColor','') color,
               coalesce(nullif(doc->>'mz','')::numeric,0) film,
               coalesce(nullif(doc->>'iLength','')::numeric,0) length,
               coalesce(nullif(doc->>'totalFee','')::numeric,0) fee,
               coalesce(doc->>'taxFlag','') tax_flag,
               coalesce(doc->>'gyDetails','') route,
               coalesce(doc->>'bz','') remark,
               left(coalesce(doc->>'prStartDate',''),10) price_from
          from records_data where tenant_id=$1 and kind='legacy.full.sailprice'
      ), agg as (
        select no,
               max(customer_code) customer_code, max(quoted_on) quoted_on,
               max(status_raw) status_raw, max(maker) maker,
               max(auditor) auditor, max(audited_on) audited_on,
               max(price_from) price_from,
               count(*)::int line_cnt,
               count(distinct material_code)::int product_cnt,
               round(sum(fee),3) fee_total,
               count(*) filter (where route <> '')::int route_cnt,
               count(*) filter (where remark <> '')::int remark_cnt
          from q group by no
      )`;

    const where = `where ($2::text is null or a.no ilike $2::text)
        and ($3::text is null or a.customer_code = $3::text)`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select a.*, coalesce(b.doc->>'khjc', b.doc->>'khqc', '') customer_name
         from agg a
         left join records_data b on b.tenant_id=$1 and b.kind='legacy.full.pubkhxx'
              and coalesce(b.doc->>'khdm','') = a.customer_code
        ${where} order by a.no desc limit $4 offset $5`,
      [tenantId, kw, cust, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ n: string }>(
      `${base} select count(*)::text n from agg a ${where}`, [tenantId, kw, cust]);

    const sumR = await pool.query<{ orders: string; lines: string; custs: string; fee: string;
      audited: string; with_route: string; with_remark: string; mn: string; mx: string }>(
      `select count(distinct btrim(coalesce(doc->>'bjdh','')))::text orders,
              count(*)::text lines,
              count(distinct coalesce(doc->>'khdm',''))::text custs,
              round(sum(coalesce(nullif(doc->>'totalFee','')::numeric,0)),3)::text fee,
              count(*) filter (where coalesce(doc->>'zt','')='03')::text audited,
              count(*) filter (where coalesce(doc->>'gyDetails','')<>'')::text with_route,
              count(*) filter (where coalesce(doc->>'bz','')<>'')::text with_remark,
              min(left(coalesce(doc->>'bjsj',''),10)) mn,
              max(left(coalesce(doc->>'bjsj',''),10)) mx
         from records_data where tenant_id=$1 and kind='legacy.full.sailprice'`, [tenantId]);
    const sm = sumR.rows[0];

    // 注意：records_data 自连接时两表都有 doc 列，必须带别名，否则 "column reference doc is ambiguous"
    const custs = await pool.query<{ code: string; name: string }>(
      `select distinct coalesce(d.doc->>'khdm','') code,
              coalesce(b.doc->>'khjc', b.doc->>'khqc', '') name
         from records_data d
         left join records_data b on b.tenant_id=$1 and b.kind='legacy.full.pubkhxx'
              and coalesce(b.doc->>'khdm','') = coalesce(d.doc->>'khdm','')
        where d.tenant_id=$1 and d.kind='legacy.full.sailprice' and coalesce(d.doc->>'khdm','') <> ''
        order by 1`, [tenantId]);

    const STATUS: Record<string, string> = { '01': '草稿', '03': '已审核' };

    return {
      items: rows.rows.map((a) => ({
        id: a.no,
        orderNo: a.no,
        customerCode: a.customer_code,
        customerName: a.customer_name ?? '',
        quotedOn: a.quoted_on,
        statusRaw: a.status_raw,
        statusLabel: STATUS[a.status_raw] ?? `码值 ${a.status_raw}`,
        maker: a.maker,
        auditor: a.auditor,
        auditedOn: a.audited_on,
        priceFrom: a.price_from,
        lineCount: Number(a.line_cnt ?? 0),
        productCount: Number(a.product_cnt ?? 0),
        feeTotal: round2(Number(a.fee_total ?? 0)),
        lineWithRoute: Number(a.route_cnt ?? 0),
        lineWithRemark: Number(a.remark_cnt ?? 0),
      })),
      total: Number(totalR.rows[0]?.n ?? 0), page, pageSize,
      summary: {
        orders: Number(sm?.orders ?? 0),
        lines: Number(sm?.lines ?? 0),
        customers: Number(sm?.custs ?? 0),
        feeTotal: round2(Number(sm?.fee ?? 0)),
        auditedLines: Number(sm?.audited ?? 0),
        linesWithRoute: Number(sm?.with_route ?? 0),
        linesWithRemark: Number(sm?.with_remark ?? 0),
        dateRange: sm?.mn ? `${sm.mn} ~ ${sm.mx}` : '',
      },
      customers: custs.rows.map((c) => ({ code: c.code, name: c.name || c.code })),
      filters: { keyword: keyword || null, customerCode: customerCode || null },
      note: 'sailprice 一行 = 一条报价明细；本接口按 bjdh 聚合成单。'
        + 'totalFee 是加工价（含税/不含税两态混标，税额换算做不了：现有数据没有税率表）。'
        + '行金额不能跨单加总——明细单价单位不统一，这里只给单内加工价合计。',
    };
  });

  /**
   * 报价单明细（GET quotation/lines?orderNo=xxx）
   *
   * 不用 quotation/{} 形式：那条规则会和 quotation/tax-comparison 抢匹配。
   *
   * 一条记录 = 一个物料的报价：型材号 / 表面材质 / 颜色 / 长度 / 膜厚 / 加工价 /
   * 工艺路线（gyDetails）/ 议价备注（bz）。工艺路线与备注是别处看不到的信息。
   */
  routes.set('GET quotation/lines', async (input) => {
    const { query } = asPageInput(input);
    const bjdh = str(query?.orderNo)?.trim() ?? '';
    if (!bjdh) throw pageFail('MISSING_ORDER_NO', '报价单号必填（?orderNo=）', 400);
    const tenantId = currentTenantId();
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.sailprice'
          and btrim(coalesce(doc->>'bjdh',''))=$2
        order by coalesce(nullif(doc->>'cx','')::int,0)`, [tenantId, bjdh]);
    if (!r.rowCount) throw pageFail('NOT_FOUND', `报价单 ${bjdh} 不存在`, 404);
    const items = r.rows.map((x) => {
      const d = x.doc;
      return {
        lineNo: String(d.cx ?? ''),
        materialCode: String(d.wldm ?? ''),
        moldNo: String(d.pmno ?? ''),
        surface: String(d.bjcz ?? ''),
        color: String(d.iColor ?? ''),
        length: round2(n(d.iLength)),
        film: round2(n(d.mz)),
        unit: String(d.jldw ?? ''),
        fee: round2(n(d.totalFee)),
        taxFlag: String(d.taxFlag ?? ''),
        route: String(d.gyDetails ?? ''),
        remark: String(d.bz ?? ''),
        priceFrom: String(d.prStartDate ?? '').slice(0, 10),
        priceTo: String(d.prEndDate ?? '').slice(0, 10),
      };
    });
    const first = r.rows[0].doc;
    return {
      orderNo: bjdh,
      customerCode: String(first.khdm ?? ''),
      quotedOn: String(first.bjsj ?? '').slice(0, 10),
      statusRaw: String(first.zt ?? ''),
      maker: String(first.makePerson ?? ''),
      auditor: String(first.auditPerson ?? ''),
      auditedOn: String(first.auditDate ?? '').slice(0, 10),
      feeTotal: round2(items.reduce((s2, x) => s2 + x.fee, 0)),
      items,
      total: items.length,
      note: '行金额（加工价）不能跨单加总：不同物料的单价计量单位不一致。',
    };
  });

  // ── 报价提交（新实体，校验物料真实）─────────────────────
  routes.set('POST quotation/submit', async (input) => {
    const b = bodyOf(input);
    const customer = need(str(b.customer) ?? str(b.customerCode), 'customer');
    const rawLines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]) : [];
    if (rawLines.length === 0) throw pageFail('EMPTY_LINES', '报价至少一行', 400);
    const cust = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx' and doc->>'khdm'=$2`,
      [currentTenantId(), customer]);
    if (Number(cust.rows[0]?.c ?? 0) === 0) throw pageFail('CUSTOMER_NOT_FOUND', `客户 ${customer} 不存在`, 404);
    const lines: Array<Record<string, unknown>> = [];
    for (const [i, l] of rawLines.entries()) {
      const sku = need(str(l.sku), `lines[${i}].sku`);
      // 物料必须存在于 pubclxx 或 wlmz（两个体系都可能）
      const hit = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id=$1
            and ((kind='legacy.full.pubclxx' and doc->>'cldm'=$2) or (kind='legacy.full.wlmz' and doc->>'wlxh'=$2))`,
        [currentTenantId(), sku]);
      if (Number(hit.rows[0]?.c ?? 0) === 0) {
        throw pageFail('MATERIAL_NOT_FOUND', `lines[${i}] 物料 ${sku} 不存在（pubclxx/wlmz 都没有）`, 404);
      }
      const qty = n(l.qty);
      const price = n(l.unitPrice);
      if (qty <= 0) throw pageFail('INVALID_QTY', `lines[${i}].qty 必须 > 0`, 400);
      lines.push({ sku, name: str(l.name) ?? '', qty, unitPrice: price, amount: round2(qty * price) });
    }
    const total = round2(lines.reduce((s, l) => s + n(l.amount), 0));
    const store = storeOf();
    const code = str(b.code) ?? `QT-${Date.now()}`;
    if (await store.has(KIND_QUOTATION, code)) {
      throw pageFail('ALREADY_EXISTS', `报价单 ${code} 已存在`, 409);
    }
    const doc = {
      id: code, code, customer, currency: str(b.currency) ?? 'CNY',
      status: 'SUBMITTED', totalAmount: total, lines,
      submittedAt: new Date().toISOString(), submittedBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_QUOTATION, code, doc);
    return doc;
  });

  // ── 报价加工价的价税口径（taxFlag 分组，不算税率）──────
  // 口径修正（2026-12-04）：原先取 avg(bjcz) 当"均价"是错的 —— 字段语义字典里
  // sailprice.bjcz = 表面材质（varchar，实测全为 6063 铝牌号）。真价格是 totalFee（总费用→加工价）。
  // 老库无税率表，只做标识分组与加工价分布，不做税额换算。
  routes.set('GET quotation/tax-comparison', async (input) => {
    const { query } = asPageInput(input);
    const sku = str(query?.sku) ?? str(query?.wldm);
    const tenantId = currentTenantId();
    const where = ["tenant_id=$1", "kind='legacy.full.sailprice'"];
    const args: unknown[] = [tenantId];
    if (sku) { args.push(sku); where.push(`doc->>'wldm'=$${args.length}`); }
    const W = where.join(' and ');

    const g = await pool.query<{
      tax: string; cnt: string; sum_fee: string; avg_fee: string; min_fee: string | null; max_fee: string | null;
    }>(
      `select coalesce(doc->>'taxFlag','') tax, count(*)::text cnt,
              coalesce(sum(nullif(doc->>'totalFee','')::numeric),0)::text sum_fee,
              coalesce(avg(nullif(doc->>'totalFee','')::numeric),0)::text avg_fee,
              min(nullif(doc->>'totalFee','')::numeric)::text min_fee,
              max(nullif(doc->>'totalFee','')::numeric)::text max_fee
         from records_data where ${W} group by 1 order by 1`,
      args);

    const s = await pool.query<{
      lines: string; orders: string; customers: string;
      period_set: string; component_rows: string; draft_rows: string;
    }>(
      `select count(*)::text lines,
              count(distinct doc->>'bjdh')::text orders,
              count(distinct doc->>'khdm')::text customers,
              count(*) filter (where coalesce(doc->>'prStartDate','') not in ('', '2000-01-01 0:00:00'))::text period_set,
              count(*) filter (where coalesce(nullif(doc->>'pressFee','')::numeric,0)
                                 + coalesce(nullif(doc->>'colorFee','')::numeric,0)
                                 + coalesce(nullif(doc->>'machinFee','')::numeric,0)
                                 + coalesce(nullif(doc->>'boxFee','')::numeric,0)
                                 + coalesce(nullif(doc->>'materialPrice','')::numeric,0) > 0)::text component_rows,
              count(*) filter (where doc->>'zt' = '01')::text draft_rows
         from records_data where ${W}`,
      args);

    // 同一物料多条报价（价期又都没设 → 无法判断哪条生效）
    const dup = await pool.query<{ wldm: string; cnt: string; flags: string }>(
      `select coalesce(doc->>'wldm','') wldm, count(*)::text cnt,
              string_agg(distinct coalesce(doc->>'taxFlag','-'), ',' order by coalesce(doc->>'taxFlag','-')) flags
         from records_data where ${W} group by 1 having count(*) > 1 order by 2 desc, 1 limit 50`,
      args);

    const num2 = (v: string | null): number | null => (v === null ? null : round2(Number(v)));
    return {
      items: g.rows.map((x) => ({
        taxFlag: x.tax,
        taxLabel: x.tax === '0' ? '不含税' : x.tax === '1' ? '含税' : '未标',
        lineCount: Number(x.cnt),
        feeTotal: round2(Number(x.sum_fee)),
        feeAvg: round2(Number(x.avg_fee)),
        feeMin: num2(x.min_fee),
        feeMax: num2(x.max_fee),
      })),
      summary: {
        lineCount: Number(s.rows[0]?.lines ?? 0),
        orderCount: Number(s.rows[0]?.orders ?? 0),
        customerCount: Number(s.rows[0]?.customers ?? 0),
        pricePeriodSetRows: Number(s.rows[0]?.period_set ?? 0),
        componentFeeRows: Number(s.rows[0]?.component_rows ?? 0),
        draftRows: Number(s.rows[0]?.draft_rows ?? 0),
      },
      duplicateSkus: dup.rows.map((x) => ({ materialCode: x.wldm, quoteCount: Number(x.cnt), taxFlags: x.flags })),
      filters: { sku: sku ?? null },
      total: g.rows.length,
      note: '报价加工价取 totalFee（总费用→加工价）；bjcz 是表面材质不是价格；现有数据没有税率表，只按 taxFlag 分组不做税额换算',
    };
  });

  // ── 报价采纳 ──────────────────────────────────────────
  routes.set('POST quote/adoption', async (input) => {
    const b = bodyOf(input);
    const quoteId = need(str(b.quoteId) ?? str(b.bjdh), 'quoteId');
    const hit = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.sailprice'
          and (doc->>'bjdh'=$2 or key=$2) limit 1`, [currentTenantId(), quoteId]);
    if (!hit.rowCount) throw pageFail('NOT_FOUND', `报价 ${quoteId} 不存在`, 404);
    const store = storeOf();
    const key = `ADOPT-${quoteId}`;
    const existing = await store.get<Record<string, unknown>>('quoteAdoption', key);
    if (existing) return { ...existing.doc, replayed: true };
    const doc = {
      adoptionId: key, quoteId,
      materialCode: String(hit.rows[0].doc.wldm ?? ''),
      customerCode: String(hit.rows[0].doc.khdm ?? ''),
      adoptedPrice: n(hit.rows[0].doc.bjcz),
      adoptedAt: new Date().toISOString(), adoptedBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.sailprice', key: quoteId },
    };
    await store.insert('quoteAdoption', key, doc);
    return { ...doc, replayed: false };
  });

  // ── 客户报价（sailprice + pubkhxx）──────────────────────
  routes.set('GET customer-quotes', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'sailprice',
      keyword: { fields: ['khdm', 'bjdh', 'wldm'], value: str(query?.keyword) },
      orderBy: { field: 'bjsj', dir: 'desc' },
      page, pageSize,
    });
    const cust = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [currentTenantId()]);
    const nameMap = new Map(cust.rows.map((x) => [String(x.doc.khdm ?? ''), String(x.doc.khqc ?? '')]));
    return {
      items: r.items.map((q) => ({
        customerId: String(q.khdm ?? ''),
        customerName: nameMap.get(String(q.khdm ?? '')) ?? String(q.khdm ?? ''),
        quoteId: String(q.bjdh ?? ''),
        quoteNo: String(q.bjdh ?? ''),
        amount: round2(n(q.totalFee)),
        currency: 'CNY',
        status: str(q.auditDate) ? 'AUDITED' : 'DRAFT',
        materialCode: String(q.wldm ?? ''),
        quotedOn: String(q.bjsj ?? ''),
      })),
      total: r.total, page, pageSize,
    };
  });

  // ── 供应商（cljhcgdnr.khdm 去重 + pubkhxx 名称）──────────
  routes.set('GET suppliers', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();
    const r = await pool.query<{ khdm: string; cnt: string; amt: string; last: string }>(
      `select coalesce(doc->>'khdm','') khdm, count(*)::text cnt,
              coalesce(sum(nullif(doc->>'cgsl','')::numeric * nullif(doc->>'cgxj','')::numeric),0)::text amt,
              max(coalesce(doc->>'zdrq','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
          and coalesce(doc->>'khdm','') <> ''
          ${kw ? "and coalesce(doc->>'khdm','') ilike $2" : ''}
        group by 1 order by 3 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'khdm',''))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.cljhcgdnr' and coalesce(doc->>'khdm','') <> ''`, [tenantId]);
    const cust = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const nameMap = new Map(cust.rows.map((x) => [String(x.doc.khdm ?? ''), String(x.doc.khqc ?? x.doc.khjc ?? '')]));
    const items = r.rows.map((x) => {
      const name = nameMap.get(x.khdm) ?? '';
      return {
        id: x.khdm,
        code: x.khdm,
        name: name || x.khdm,
        nameMissing: name === '',
        category: 'purchase',
        status: 'active',
        rating: 0,
        lineCount: Number(x.cnt),
        purchaseAmount: round2(Number(x.amt)),
        lastPurchasedAt: x.last,
      };
    });
    return {
      items, total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      nameMissingCount: items.filter((x) => x.nameMissing).length,
      note: '现有数据没有供应商主数据表；从 cljhcgdnr.khdm 去重，名称取 pubkhxx（缺名称标 nameMissing）',
    };
  });

  // ── 供应商评审 ─────────────────────────────────────────
  routes.set('POST supplier-reviews', async (input) => {
    const b = bodyOf(input);
    const requestId = need(str(b.requestId), 'requestId');
    const supplierIds = Array.isArray(b.supplierIds) ? b.supplierIds.filter((x): x is string => typeof x === 'string') : [];
    if (supplierIds.length === 0) throw pageFail('EMPTY_SUPPLIERS', 'supplierIds 不能为空', 400);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_SUPPLIER_REVIEW, requestId);
    if (existing) return { ...existing.doc, replayed: true };
    const tenantId = currentTenantId();
    const found: string[] = [];
    for (const sid of supplierIds) {
      const r = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr' and doc->>'khdm'=$2`,
        [tenantId, sid]);
      if (Number(r.rows[0]?.c ?? 0) > 0) found.push(sid);
    }
    if (found.length === 0) throw pageFail('SUPPLIER_NOT_FOUND', '提交的供应商都不存在（cljhcgdnr 无采购记录）', 404);
    const doc = {
      requestId, supplierIds: found,
      rejected: supplierIds.filter((x) => !found.includes(x)),
      remark: str(b.remark) ?? '',
      status: 'submitted',
      submittedAt: new Date().toISOString(), submittedBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_SUPPLIER_REVIEW, requestId, doc);
    return { ...doc, replayed: false };
  });

  // ── 供应商比价（同一物料不同供应商单价）──────────────────
  /**
   * 同物料多供应商比价（supplier-comparison）
   *
   * 位置：采购决策。同一物料在不同供应商的采购单价差多少、该找谁买。
   *
   * 2026-12-04 核实后修正三处：
   *   ① **必须按单位分组**。`cljhcgdnr.cgxj` 的计量单位不统一（个 3,060 / 件 1,715 /
   *      只 979 / kg 650 / 支 544 …），不分组就会把「每 kg」和「每个」直接比大小。
   *   ② 原实现把只有 1 家供应商的物料也算进结果（1,237 条），那些 spread 恒 0、
   *      没有比价意义。真正有 ≥2 家可比的物料只有 **107 个**。
   *   ③ `materialName` 恒为空（采购明细只有规格 wlgg），`supplierId` 没有名字。
   *      名称分别从 `pubclxx.clmc` 与 `pubkhxx.khjc/khqc` 补。
   *
   * 口径提醒：`khdm` 在采购明细上装的是**供应商**（实测 9,097 行 khlb=02、74 行 03，
   * 无一行纯客户）；字典里标"客户代码"是通用写法。
   */
  routes.set('GET supplier-comparison', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(100, num(query?.pageSize, 20));
    const keyword = str(query?.keyword);
    // all=全部有报价的物料 / multi=仅 ≥2 家供应商（默认视图）
    const view = String(query?.view ?? '') === 'all' ? 'all' : 'multi';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;

    const base = `
      with l as (
        select coalesce(doc->>'cldm','') cldm,
               coalesce(doc->>'jldw','') unit,
               coalesce(doc->>'khdm','') supplier_code,
               coalesce(nullif(doc->>'cgxj','')::numeric,0) price,
               coalesce(doc->>'wlgg','') spec
          from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
           and coalesce(doc->>'cldm','') <> ''
           and coalesce(nullif(doc->>'cgxj','')::numeric,0) > 0
      ), g as (
        select cldm, unit, supplier_code,
               min(price) price, count(*)::int line_cnt, max(spec) spec
          from l group by 1,2,3
      ), m as (
        select cldm, unit,
               count(*)::int supplier_cnt,
               min(price) low, max(price) high,
               max(spec) spec
          from g group by 1,2
      )`;

    const where = `where ($2::text is null or m.cldm ilike $2::text or m.spec ilike $2::text
                        or exists (select 1 from records_data p where p.tenant_id=$1
                                    and p.kind='legacy.full.pubclxx'
                                    and p.doc->>'cldm'=m.cldm and p.doc->>'clmc' ilike $2::text))
        and ( $3::text = 'all' or m.supplier_cnt >= 2 )`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select m.*, coalesce(p.doc->>'clmc','') material_name
         from m
         left join records_data p on p.tenant_id=$1 and p.kind='legacy.full.pubclxx'
              and coalesce(p.doc->>'cldm','') = m.cldm
        ${where}
        order by (m.high - m.low) desc limit $4 offset $5`,
      [tenantId, kw, view, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ n: string }>(
      `${base} select count(*)::text n from m ${where}`, [tenantId, kw, view]);

    // 每个物料的各供应商报价（只取当前页用到的 cldm+unit）
    const pairs = rows.rows.map((r) => ({ cldm: r.cldm, unit: r.unit }));
    const quoteR = pairs.length
      ? await pool.query<{ cldm: string; unit: string; code: string; price: string; cnt: string }>(
        `select coalesce(doc->>'cldm','') cldm, coalesce(doc->>'jldw','') unit,
                coalesce(doc->>'khdm','') code,
                min(coalesce(nullif(doc->>'cgxj','')::numeric,0))::text price,
                count(*)::text cnt
           from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdnr'
            and coalesce(nullif(doc->>'cgxj','')::numeric,0) > 0
            and (coalesce(doc->>'cldm',''), coalesce(doc->>'jldw','')) in (
              ${pairs.map((_, i) => `($${i * 2 + 2}, $${i * 2 + 3})`).join(',')})
           group by 1,2,3`, [tenantId, ...pairs.flatMap((x) => [x.cldm, x.unit])])
      : { rows: [] as Array<{ cldm: string; unit: string; code: string; price: string; cnt: string }> };

    const nameR = await pool.query<{ code: string; name: string }>(
      `select coalesce(doc->>'khdm','') code, coalesce(nullif(doc->>'khjc',''), doc->>'khqc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const nameMap = new Map(nameR.rows.map((x) => [x.code, x.name]));
    // 2026-12-05：规格原来只取采购行的 wlgg（多数为空）→ 缺了用主数据补（材料 pubclxx.gg / 型材 wlmz.bz）
    const infoMap = await materialInfoMap(pool);

    const quoteMap = new Map<string, Array<{ supplierId: string; supplierName: string; unitPrice: number; lineCount: number }>>();
    for (const q of quoteR.rows) {
      const k = `${q.cldm}|${q.unit}`;
      const arr = quoteMap.get(k) ?? [];
      arr.push({
        supplierId: q.code,
        supplierName: nameMap.get(q.code) ?? '',
        unitPrice: round2(Number(q.price)),
        lineCount: Number(q.cnt),
      });
      quoteMap.set(k, arr);
    }

    const sumR = await pool.query<{ mats: string; multi: string; max_spread: string }>(
      `${base} select count(*)::text mats,
              count(*) filter (where m.supplier_cnt >= 2)::text multi,
              coalesce(max(m.high - m.low),0)::text max_spread
         from m`, [tenantId]);
    const sm = sumR.rows[0];

    return {
      items: rows.rows.map((r) => {
        const quotes = (quoteMap.get(`${r.cldm}|${r.unit}`) ?? [])
          .sort((a, b) => a.unitPrice - b.unitPrice);
        const low = Number(r.low ?? 0);
        const high = Number(r.high ?? 0);
        return {
          materialCode: r.cldm,
          materialName: r.material_name || infoMap.get(r.cldm)?.name || '',
          spec: r.spec || infoMap.get(r.cldm)?.spec || '',
          unit: r.unit || '',
          quotes,
          bestSupplierId: quotes[0]?.supplierId ?? '',
          bestSupplierName: quotes[0]?.supplierName ?? '',
          lowestPrice: round2(low),
          highestPrice: round2(high),
          spread: round2(high - low),
          spreadRate: low > 0 ? Math.round(((high - low) / low) * 10000) / 100 : 0,
          supplierCount: Number(r.supplier_cnt ?? 0),
        };
      }),
      total: Number(totalR.rows[0]?.n ?? 0), page, pageSize,
      summary: {
        materialsWithQuotes: Number(sm?.mats ?? 0),
        multiSupplierMaterials: Number(sm?.multi ?? 0),
        maxSpread: round2(Number(sm?.max_spread ?? 0)),
      },
      filters: { view, keyword: keyword || null },
      note: '按「物料 + 计量单位」分组比价：单价单位不统一（个/件/只/kg/支/卷…），不分组会把每 kg 和每个直接比大小。'
        + 'multi 视图只留 ≥2 家供应商的物料（107 个），all 视图含只有 1 家的（比价无意义，spread 恒 0）。'
        + '供应商名取 pubkhxx（采购明细 khdm 实测全是 khlb=02/03）。',
    };
  });

  routes.set('GET material-selections', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubclxx',
      filters: [{ field: 'cllb', value: str(query?.categoryCode) }],
      allowedFields: ['cllb', 'cldm'] as const,
      keyword: { fields: ['cldm', 'clmc', 'gg'], value: str(query?.keyword) },
      orderBy: { field: 'cldm' },
      page, pageSize,
    });
    return {
      items: r.items.map((m) => ({
        id: String(m.cldm ?? ''),
        code: String(m.cldm ?? ''),
        name: String(m.clmc ?? ''),
        spec: String(m.gg ?? ''),
        category: String(m.cllb ?? ''),
        unit: String(m.jldw ?? ''),
        selected: false,
      })),
      total: r.total, page, pageSize,
    };
  });

  /**
   * 物料收发统计（入库 / 出库 / 净变动 / 均价）
   *
   * 位置：库存链的「物料视角」。入库台账（/stock/receipts）看**单据**，这页看**物料本身**：
   * 某物料一共进来多少、出去多少、差多少、值多少钱、均价多少。往下才是「谁领的」（领料台账）。
   *
   * 老库两张明细（2026-12-04 实测）：
   *   `clrkdnr` 入库明细 9,808 行 / 4,610 单，字段 sl 数量 · dj 含税单价 · je 含税金额 · csj 除税金额
   *   `clckdnr` 出库明细 31,814 行 / 8,482 单，字段 sl 数量 · csj 除税金额（**没有 je / dj**）
   *   两表 `jldw` 全空 → 单位只能取物料主数据 `pubclxx.jldw`（3,584/3,584 命中，全部有单位）
   *
   * 四条口径决定：
   *   1. **数量不跨物料相加**：主数据单位有 44 种（kg/个/支/只/件/套/组/瓶…），
   *      合计数量没有意义，所以 summary 只给条数与金额，不给总量。
   *   2. **金额一律用除税 `csj`**：入库行 csj/je 恒为 88.5%（= 1/1.13，13% 税率），
   *      出库行只有 csj 没有 je —— 只有除税两侧同口径，拿含税比必然差 13%。
   *   3. **期间只能用单号年月**：入库明细没有业务日期字段（只有 rkdh=2024090001 这种单号），
   *      出库有 lysj 但入库缺 —— 统一取 left(单号,6)，实测 202409~202611。
   *   4. **单据数必须全局去重**：一张入库单含多个物料，按物料把「单据数」求和会把 4,610 单放大成 9,489。
   *
   * 均价 = 除税金额 / 数量，同物料同单位才可比。
   * 逐行单价 = 单行 csj / 单行 sl —— 同一物料码下若出现 580 元 与 30 元 两行，
   * 均价就失去意义。所以本页给「单价离散倍数」（max/min），≥3 倍进异常清单：
   * 这是**同码不同价**的数据问题（编码复用或录入错），不是"出库加价"。
   */
  routes.set('GET material-stats', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = (str(query?.keyword) ?? '').trim().toLowerCase();
    const category = (str(query?.category) ?? '').trim();
    // 期间：yyyyMM（6 位）。非法值直接忽略，不猜。
    const from = /^\d{6}$/.test(str(query?.from) ?? '') ? String(query?.from) : '';
    const to = /^\d{6}$/.test(str(query?.to) ?? '') ? String(query?.to) : '';

    /** 期间片段：只拼已校验的 6 位年月，不引入额外占位符。 */
    const period = (docField: string): string => {
      const parts: string[] = [];
      if (from) parts.push(`and left(doc->>'${docField}',6) >= '${from}'`);
      if (to) parts.push(`and left(doc->>'${docField}',6) <= '${to}'`);
      return parts.join(' ');
    };
    /** 单行单价（除税金额 / 数量）；数量为 0 或金额缺省时给 null，交给 min/max 忽略。 */
    const rowPrice = `nullif(nullif(doc->>'csj','')::numeric / nullif(doc->>'sl','')::numeric, 0)`;

    const agg = await pool.query<{
      code: string; name: string; spec: string; unit: string; lb: string;
      in_qty: string; in_amt: string; in_docs: string;
      out_qty: string; out_amt: string; out_docs: string;
      in_pmin: string | null; in_pmax: string | null;
      out_pmin: string | null; out_pmax: string | null;
      p_from: string; p_to: string;
    }>(
      `with i as (
         select doc->>'cldm' c,
                sum(nullif(doc->>'sl','')::numeric) qty,
                sum(nullif(doc->>'csj','')::numeric) amt,
                count(distinct doc->>'rkdh') docs,
                min(case when coalesce(nullif(doc->>'sl','')::numeric,0) <> 0 then ${rowPrice} end) pmin,
                max(case when coalesce(nullif(doc->>'sl','')::numeric,0) <> 0 then ${rowPrice} end) pmax,
                min(left(doc->>'rkdh',6)) p1, max(left(doc->>'rkdh',6)) p2
           from records_data
          where tenant_id=$1 and kind='legacy.full.clrkdnr' ${period('rkdh')}
          group by 1
       ), o as (
         select doc->>'cldm' c,
                sum(nullif(doc->>'sl','')::numeric) qty,
                sum(nullif(doc->>'csj','')::numeric) amt,
                count(distinct doc->>'ckdh') docs,
                min(case when coalesce(nullif(doc->>'sl','')::numeric,0) <> 0 then ${rowPrice} end) pmin,
                max(case when coalesce(nullif(doc->>'sl','')::numeric,0) <> 0 then ${rowPrice} end) pmax,
                min(left(doc->>'ckdh',6)) p1, max(left(doc->>'ckdh',6)) p2
           from records_data
          where tenant_id=$1 and kind='legacy.full.clckdnr' ${period('ckdh')}
          group by 1
       )
       select coalesce(i.c, o.c) code,
              coalesce(p.doc->>'clmc','') name,
              coalesce(p.doc->>'gg','') spec,
              coalesce(p.doc->>'jldw','') unit,
              coalesce(p.doc->>'cllb','') lb,
              coalesce(i.qty,0)::text in_qty, coalesce(i.amt,0)::text in_amt, coalesce(i.docs,0)::text in_docs,
              coalesce(o.qty,0)::text out_qty, coalesce(o.amt,0)::text out_amt, coalesce(o.docs,0)::text out_docs,
              i.pmin::text in_pmin, i.pmax::text in_pmax, o.pmin::text out_pmin, o.pmax::text out_pmax,
              least(coalesce(i.p1, '999999'), coalesce(o.p1, '999999')) p_from,
              greatest(coalesce(i.p2, '000000'), coalesce(o.p2, '000000')) p_to
         from i full join o on i.c = o.c
         left join records_data p
                on p.tenant_id=$1 and p.kind='legacy.full.pubclxx'
               and p.doc->>'cldm' = coalesce(i.c, o.c)
        where coalesce(i.c, o.c) is not null`, [tenantId]);

    // 单据数全局去重：一张单含多个物料，逐物料求和会把单数放大
    const docR = await pool.query<{ in_docs: string; out_docs: string }>(
      `select (select count(distinct doc->>'rkdh') from records_data
                where tenant_id=$1 and kind='legacy.full.clrkdnr' ${period('rkdh')})::text in_docs,
              (select count(distinct doc->>'ckdh') from records_data
                where tenant_id=$1 and kind='legacy.full.clckdnr' ${period('ckdh')})::text out_docs`,
      [tenantId]);

    const catR = await pool.query<{ code: string; name: string }>(
      `select doc->>'cllbdm' code, coalesce(doc->>'cllbmc','') name
         from records_data where tenant_id=$1 and kind='legacy.full.pubcllb'`, [tenantId]);
    const catName = new Map(catR.rows.map((x) => [x.code, x.name]));

    type Row = {
      materialId: string; materialName: string; spec: string; unit: string;
      categoryCode: string; categoryName: string;
      inQty: number; inAmount: number; inUnitPrice: number;
      outQty: number; outAmount: number; outUnitPrice: number;
      netQty: number; netAmount: number;
      inDocs: number; outDocs: number;
      inPriceMin: number; inPriceMax: number; outPriceMin: number; outPriceMax: number;
      priceSpread: number;
    };
    const all: Row[] = agg.rows.map((r) => {
      const inQty = round2(Number(r.in_qty));
      const inAmount = round2(Number(r.in_amt));
      const outQty = round2(Number(r.out_qty));
      const outAmount = round2(Number(r.out_amt));
      const inPriceMin = round2(Number(r.in_pmin ?? 0));
      const inPriceMax = round2(Number(r.in_pmax ?? 0));
      const outPriceMin = round2(Number(r.out_pmin ?? 0));
      const outPriceMax = round2(Number(r.out_pmax ?? 0));
      const spreadOf = (lo: number, hi: number): number => (lo > 0 && hi > 0 ? round2(hi / lo) : 1);
      return {
        materialId: r.code,
        materialName: r.name,
        spec: r.spec,
        unit: r.unit,
        categoryCode: r.lb,
        categoryName: r.lb ? catName.get(r.lb) ?? '' : '',
        inQty, inAmount,
        inUnitPrice: inQty > 0 ? round2(inAmount / inQty) : 0,
        outQty, outAmount,
        outUnitPrice: outQty > 0 ? round2(outAmount / outQty) : 0,
        netQty: round2(inQty - outQty),
        netAmount: round2(inAmount - outAmount),
        inDocs: Number(r.in_docs),
        outDocs: Number(r.out_docs),
        inPriceMin, inPriceMax, outPriceMin, outPriceMax,
        priceSpread: Math.max(spreadOf(inPriceMin, inPriceMax), spreadOf(outPriceMin, outPriceMax)),
      };
    });

    const pFrom = agg.rows.reduce<string>((s2, r) => {
      const v = r.p_from ?? '';
      return v && v !== '999999' && (s2 === '' || v < s2) ? v : s2;
    }, '');
    const pTo = agg.rows.reduce<string>((s2, r) => {
      const v = r.p_to ?? '';
      return v && v !== '000000' && (s2 === '' || v > s2) ? v : s2;
    }, '');

    const summary = {
      materials: all.length,
      inDocs: Number(docR.rows[0]?.in_docs ?? 0),
      outDocs: Number(docR.rows[0]?.out_docs ?? 0),
      inAmount: round2(all.reduce((s2, x) => s2 + x.inAmount, 0)),
      outAmount: round2(all.reduce((s2, x) => s2 + x.outAmount, 0)),
      netAmount: round2(all.reduce((s2, x) => s2 + x.netAmount, 0)),
      unitCount: new Set(all.map((x) => x.unit).filter(Boolean)).size,
      periodFrom: pFrom === '999999' ? '' : pFrom,
      periodTo: pTo === '000000' ? '' : pTo,
      noUnit: all.filter((x) => !x.unit).length,
      noAmount: all.filter((x) => x.inAmount === 0 && x.outAmount === 0).length,
      spreadCount: all.filter((x) => x.priceSpread >= 3).length,
    };

    const matched = all.filter((x) => {
      if (category && x.categoryCode !== category) return false;
      if (kw) {
        const hay = `${x.materialId} ${x.materialName} ${x.spec}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    }).sort((a, b) => (b.inAmount + b.outAmount) - (a.inAmount + a.outAmount));

    // 按类别归集（金额才可比，数量跨单位不可加）
    const byCat = new Map<string, { code: string; name: string; materials: number; inAmount: number; outAmount: number }>();
    for (const x of all) {
      const code = x.categoryCode || '(未分类)';
      const cur = byCat.get(code) ?? {
        code,
        name: x.categoryName || (x.categoryCode ? '' : '物料主数据没有类别'),
        materials: 0, inAmount: 0, outAmount: 0,
      };
      cur.materials += 1;
      cur.inAmount = round2(cur.inAmount + x.inAmount);
      cur.outAmount = round2(cur.outAmount + x.outAmount);
      byCat.set(code, cur);
    }
    const categoryStats = [...byCat.values()]
      .map((c) => ({ ...c, netAmount: round2(c.inAmount - c.outAmount) }))
      .sort((a, b) => b.inAmount - a.inAmount);
    const categoryOptions = categoryStats
      .filter((c) => c.code !== '(未分类)')
      .map((c) => ({ code: c.code, name: c.name || c.code }));

    // 同码不同价：同一物料码的逐行单价倍数 ≥3，均价已不可信
    const priceSpread = all
      .filter((x) => x.priceSpread >= 3)
      .sort((a, b) => b.priceSpread - a.priceSpread)
      .slice(0, 10)
      .map((x) => ({
        materialId: x.materialId, materialName: x.materialName, unit: x.unit,
        inPriceMin: x.inPriceMin, inPriceMax: x.inPriceMax,
        outPriceMin: x.outPriceMin, outPriceMax: x.outPriceMax,
        priceSpread: x.priceSpread,
      }));

    const start = (page - 1) * pageSize;
    return {
      items: matched.slice(start, start + pageSize),
      total: matched.length, page, pageSize,
      summary,
      categoryStats,
      categoryOptions,
      priceSpread,
      filters: {
        keyword: kw || null, category: category || null,
        from: from || null, to: to || null,
      },
      note: '数量不跨物料相加：计量单位 44 种（kg/个/支/只/件/套…，取自物料主数据，3,584 个物料全部有单位），'
        + '合计数量没有意义，汇总只给单据数与金额。金额统一用除税 csj：入库行 csj/je 恒为 88.5%（=1/1.13），'
        + '出库行没有 je 字段 —— 只有除税两侧可比。期间按单号前 6 位（202409~202611），'
        + '因为入库明细没有业务日期字段、出库的 lysj 在入库侧缺失，取单号年月是唯一两侧同口径的做法。'
        + '净变动 = 入库 − 出库，是期间净流入，不是库存余额（期初未含）。'
        + '「单价离散」= 同物料码内逐行单价 max/min，≥3 倍说明同码不同价（编码复用或录入错），均价不可信。',
    };
  });

  // ── 规格录入（wlmz）────────────────────────────────────
  routes.set('GET spec-entry', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'wlmz',
      keyword: { fields: ['wlxh', 'wlmc', 'khcpmc'], value: str(query?.keyword) },
      orderBy: { field: 'wlxh' },
      page, pageSize,
    });
    return {
      items: r.items.map((w) => ({
        id: String(w.wlxh ?? ''),
        materialCode: String(w.wlxh ?? ''),
        materialName: String(w.wlmc ?? ''),
        width: n(w.produceWidth), height: n(w.produceHeight), length: n(w.produceLength),
        weight: n(w.productWeight),
        // 2026-12-05：原取 lenErrScope / heatTreat，wlmz 里这两个键不存在 → 两列全空。
        // 真实键：fixLengthError（±0.3 这类，884/905 有值）、t_heartTreat（T6，565/905 有值）
        tolerance: String(w.fixLengthError ?? w.lenErrScope ?? ''),
        heatTreat: String(w.t_heartTreat ?? w.heatTreat ?? ''),
      })),
      total: r.total, page, pageSize,
    };
  });

  routes.set('POST spec-entry', async (input) => {
    const b = bodyOf(input);
    const materialCode = need(str(b.materialCode), 'materialCode');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.wlmz' and doc->>'wlxh'=$2`,
      [currentTenantId(), materialCode]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('MATERIAL_NOT_FOUND', `物料模具 ${materialCode} 不存在`, 404);
    const store = storeOf();
    const doc = {
      materialCode,
      width: n(b.width), height: n(b.height), length: n(b.length), weight: n(b.weight),
      tolerance: str(b.tolerance) ?? '',
      enteredAt: new Date().toISOString(), enteredBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.wlmz', key: materialCode },
    };
    await store.put('specEntry', materialCode, doc);
    return { id: materialCode, ...doc };
  });

  // ── 切割方案预览（按 wlmz 长度与板宽算条数）────────────
  routes.set('POST cutting-plans/preview', async (input) => {
    const b = bodyOf(input);
    const materialCode = need(str(b.materialCode), 'materialCode');
    const hit = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.wlmz' and doc->>'wlxh'=$2 limit 1`,
      [currentTenantId(), materialCode]);
    if (!hit.rowCount) throw pageFail('MATERIAL_NOT_FOUND', `物料 ${materialCode} 不存在（wlmz）`, 404);
    const w = hit.rows[0].doc;
    const boardLengthMm = n(b.boardLengthMm, 6000);
    const kerfMm = n(b.kerfMm, 3);
    const pieceLengthMm = n(w.produceLength) || n(b.pieceLengthMm, 0);
    if (pieceLengthMm <= 0) throw pageFail('NO_LENGTH', `物料 ${materialCode} 没有生产长度（produceLength=0），无法排切`, 400);
    const perBoard = Math.floor((boardLengthMm + kerfMm) / (pieceLengthMm + kerfMm));
    const needQty = n(b.quantity, 0);
    const boards = needQty > 0 ? Math.ceil(needQty / Math.max(1, perBoard)) : 0;
    return {
      planId: `CUT-${materialCode}-${Date.now()}`,
      planName: `${materialCode} 排切`,
      boardWidthMm: n(w.produceWidth),
      boardHeightMm: n(w.produceHeight),
      boardLengthMm,
      pieceLengthMm,
      kerfMm,
      perBoardCount: perBoard,
      requiredBoards: boards,
      wasteRate: boardLengthMm > 0
        ? Math.round(((boardLengthMm - perBoard * pieceLengthMm) / boardLengthMm) * 10000) / 100 : 0,
      items: [{
        id: `${materialCode}-1`,
        materialCode,
        materialName: String(w.wlmc ?? ''),
        lengthMm: pieceLengthMm,
        widthMm: n(w.produceWidth),
        quantity: needQty,
        grainDirection: String(w.cutEnd ?? ''),
      }],
      updatedAt: new Date().toISOString(),
      note: 'perBoardCount = floor((板长+锯缝)/(料长+锯缝))；wasteRate 为理论余料率',
    };
  });

  // ── BOM 版本（wlPmNo 1,430）────────────────────────────
  routes.set('GET engineering/bomRevision/get', async (input) => {
    const { query } = asPageInput(input);
    const wlxh = need(str(query?.wlxh) ?? str(query?.materialCode), 'wlxh');
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.wlPmNo' and doc->>'wlxh'=$2
        order by doc->>'pmNO'`, [currentTenantId(), wlxh]);
    if (!r.rowCount) throw pageFail('NOT_FOUND', `物料 ${wlxh} 没有排模版本（wlPmNo）`, 404);
    const w = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.wlmz' and doc->>'wlxh'=$2 limit 1`,
      [currentTenantId(), wlxh]);
    return {
      wlxh,
      materialName: String(w.rows[0]?.doc.wlmc ?? ''),
      revisions: r.rows.map((x) => ({
        pmNo: String(x.doc.pmNO ?? ''),
        cutFlag: x.doc.cutFlag ?? null,
        bestTccd: x.doc.bestTccd ?? null,
        fixLength: x.doc.fixLength ?? null,
        surThickness: x.doc.surThickness ?? null,
        heatTreat: x.doc.heatTreat ?? null,
        stopped: String(x.doc.pmStopFlag ?? '') === '1',
        roadMap: x.doc.roadMapDetails ?? null,
      })),
      total: r.rows.length,
      note: 'BOM 版本 = 排模号 pmNO；roadMapDetails 是现有数据唯一的工艺路线文本',
    };
  });

  // ── 工单（完工明细按报工单聚合）────────────────────────
  routes.set('GET work-orders', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ dj: string; cnt: string; kg: string; last: string }>(
      `select coalesce(doc->>'sourceDjbh','') dj, count(*)::text cnt,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg,
              max(coalesce(doc->>'finishDate','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and coalesce(doc->>'sourceDjbh','') <> ''
          ${kw ? "and coalesce(doc->>'sourceDjbh','') ilike $2" : ''}
        group by 1 order by 4 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'sourceDjbh',''))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails' and coalesce(doc->>'sourceDjbh','') <> ''`,
      [tenantId]);
    return {
      items: r.rows.map((x) => ({
        id: x.dj, code: x.dj, name: `工单 ${x.dj}`,
        outputKg: round2(Number(x.kg)), recordCount: Number(x.cnt), lastReportedAt: x.last,
      })),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      note: '工单号来自完工明细 sourceDjbh；空号行（185,748 行）不参与',
    };
  });

  routes.set('POST work-reports', async (input) => {
    const b = bodyOf(input);
    const workOrderId = need(str(b.workOrderId), 'workOrderId');
    const quantity = n(b.quantity);
    if (quantity <= 0) throw pageFail('INVALID_QTY', 'quantity 必须 > 0', 400);
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          and doc->>'sourceDjbh'=$2`, [currentTenantId(), workOrderId]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('WORK_ORDER_NOT_FOUND', `工单 ${workOrderId} 不存在`, 404);
    const store = storeOf();
    const reportId = `${workOrderId}:${Date.now()}`;
    await store.insert('workReport', reportId, {
      reportId, workOrderId, quantity: round2(quantity),
      hours: round2(n(b.hours)),
      remark: str(b.remark) ?? '',
      reportedAt: new Date().toISOString(), reportedBy: currentTenantId(), version: '1',
    });
    return { reportId, workOrderId, quantity: round2(quantity), hours: round2(n(b.hours)) };
  });

  // ── 岗位体系（sys_power 214）───────────────────────────
  routes.set('GET job-system', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    // 实测列：HC(层级) / ID / CZQX(操作名) / MKID / MKMC(模块名) / dataOrder / displayOrder
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.sys_power'
        order by (doc->>'displayOrder')::int nulls last limit 500`, [tenantId]);
    const items = r.rows.map((x) => ({
      id: String(x.doc.ID ?? ''),
      code: String(x.doc.MKID ?? x.doc.ID ?? ''),
      name: `${String(x.doc.MKMC ?? '')}·${String(x.doc.CZQX ?? '')}`,
      moduleName: String(x.doc.MKMC ?? ''),
      action: String(x.doc.CZQX ?? ''),
      level: n(x.doc.HC),
      description: '',
      displayOrder: n(x.doc.displayOrder),
      dataOrder: n(x.doc.dataOrder),
      createdAt: '', updatedAt: '',
    }));
    const modules = [...new Set(items.map((x) => x.moduleName).filter(Boolean))];
    return {
      items, total: items.length,
      moduleCount: modules.length,
      modules,
      note: 'sys_power 214 行 = 模块×操作 的权限点清单，不是职级表',
    };
  });

  // ── 工厂（pubbmxx 26 造"厂区"视角）────────────────────
  routes.set('GET factories', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'pubbmxx',
      keyword: { fields: ['bmdm', 'bmmc'], value: str(query?.keyword) },
      orderBy: { field: 'bmdm' },
      page, pageSize,
    });
    return {
      items: r.items.map((d) => ({
        id: String(d.bmdm ?? ''),
        code: String(d.bmdm ?? ''),
        name: String(d.bmmc ?? ''),
        region: String(d.bmxz ?? ''),
        status: String(d.stopFlag ?? '') === '1' ? 'stopped' : 'active',
        headcount: n(d.bmrs),
      })),
      total: r.total, page, pageSize,
      note: '现有数据没有"厂区"表；factories 用部门层级（pubbmxx 26 行）表达',
    };
  });

  routes.set('POST factories/review', async (input) => {
    const b = bodyOf(input);
    const targetId = need(str(b.targetId), 'targetId');
    const requestId = need(str(b.requestId), 'requestId');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubbmxx' and doc->>'bmdm'=$2`,
      [currentTenantId(), targetId]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `部门/厂区 ${targetId} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_FACTORY_REVIEW, requestId);
    if (existing) return { ...existing.doc, replayed: true };
    const doc = {
      requestId, targetId,
      kind: str(b.kind) ?? 'factory',
      operator: str(b.operator) ?? currentTenantId(),
      status: 'submitted',
      submittedAt: new Date().toISOString(), version: '1',
    };
    await store.insert(KIND_FACTORY_REVIEW, requestId, doc);
    return { ...doc, replayed: false };
  });

  // ── 客户信用（pubkhxx.xyed）────────────────────────────
  /**
   * 客户结算与授信（customer-credit）
   *
   * 位置：接单 / 发货前的信用把关。销售要知道这家客户是现款还是月结、账期几天、
   * 超期多久停货、能欠多少。
   *
   * 2026-12-04 修正一处范围错误 + 补齐三个真字段：
   *   ① **pubkhxx 不是客户表，是客户/供应商合表**：572 行里 khlb=01 纯客户 40、
   *      khlb=02 纯供应商 521、khlb=03 兼有 11。按 khlb in ('01','03') 过滤后
   *      真实客户只有 51 家。原实现把 572 行全当客户返回，等于把 521 家供应商
   *      也列进"客户信用"。
   *   ② 原来的 paymentTerm 读 jsfs（对的），但没给 jstcts（账期天数）——
   *      而账期才是"这家客户能欠多久"的直接答案（51 家里 3 家 60 天、48 家 0 天）。
   *   ③ 没给 maxstopday（超期停货天数）：51 家全是 60，是唯一的信用管控阈值。
   *   ④ 原 note 里 `572-withCredit` 是模板没插值，会原样显示 "572-withCredit"。
   *
   * 口径提醒：老库**没有应收账本**（只有应付款 temp_yfkqc / yfkqcye，那是我们欠供应商），
   * 所以这页看不了"客户欠我们多少钱"；只能看结算条件与授信额度。
   */
  routes.set('GET customer-credit', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    // all=全部客户 / cash=现款（账期 0 天）/ term=有账期 / mixed=客户兼供应商
    const view = ['cash', 'term', 'mixed'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;

    const store = storeOf();
    const reviews = await store.list<Record<string, unknown>>(KIND_CREDIT_REVIEW, { limit: 5000 });
    const revMap = new Map(reviews.map((x) => [x.key, x.doc as { decision?: string; newLimit?: number; reviewedAt?: string }]));

    const base = `
      with c as (
        select btrim(coalesce(doc->>'khdm','')) code,
               coalesce(doc->>'khjc','') short_name,
               coalesce(doc->>'khqc','') full_name,
               coalesce(doc->>'khlb','') category,
               coalesce(doc->>'dqdm','') region_code,
               coalesce(doc->>'currencyType','') currency,
               coalesce(nullif(doc->>'taxRate','')::numeric,0) tax_rate,
               coalesce(doc->>'jsfs','') payment_code,
               coalesce(nullif(doc->>'jstcts','')::int,0) settle_days,
               coalesce(nullif(doc->>'maxstopday','')::int,0) max_stop_days,
               coalesce(nullif(doc->>'xyed','')::numeric,0) credit_limit,
               coalesce(doc->>'yyzzhm','') tax_no,
               coalesce(doc->>'xsy','') salesman,
               coalesce(doc->>'lastUpdate','') updated_at
          from records_data
         where tenant_id=$1 and kind='legacy.full.pubkhxx'
           and coalesce(doc->>'khlb','') in ('01','03')
      )`;

    const where = `where ($2::text is null or c.code ilike $2::text
                      or c.short_name ilike $2::text or c.full_name ilike $2::text)
        and ( $3::text = 'all'
           or ($3::text = 'cash'  and c.settle_days = 0)
           or ($3::text = 'term'  and c.settle_days > 0)
           or ($3::text = 'mixed' and c.category = '03') )`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select * from c ${where} order by c.settle_days desc, c.code limit $4 offset $5`,
      [tenantId, kw, view, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ n: string }>(
      `${base} select count(*)::text n from c ${where}`, [tenantId, kw, view]);

    const sumR = await pool.query<{
      cust: string; cash: string; term: string; mixed: string;
      with_credit: string; with_taxno: string; stop_values: string;
    }>(
      `select count(*)::text cust,
              count(*) filter (where coalesce(nullif(doc->>'jstcts','')::int,0)=0)::text cash,
              count(*) filter (where coalesce(nullif(doc->>'jstcts','')::int,0)>0)::text term,
              count(*) filter (where doc->>'khlb'='03')::text mixed,
              count(*) filter (where coalesce(nullif(doc->>'xyed','')::numeric,0)>0)::text with_credit,
              count(*) filter (where coalesce(doc->>'yyzzhm','')<>'')::text with_taxno,
              coalesce(string_agg(distinct coalesce(doc->>'maxstopday',''), '/' order by coalesce(doc->>'maxstopday','')), '') stop_values
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'
          and coalesce(doc->>'khlb','') in ('01','03')`, [tenantId]);
    const partnerR = await pool.query<{ total: string; cust: string; sup: string; both: string }>(
      `select count(*)::text total,
              count(*) filter (where doc->>'khlb'='01')::text cust,
              count(*) filter (where doc->>'khlb'='02')::text sup,
              count(*) filter (where doc->>'khlb'='03')::text both
         from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx'`, [tenantId]);
    const sm = sumR.rows[0];
    const pm = partnerR.rows[0];

    const CATEGORY_LABEL: Record<string, string> = { '01': '客户', '02': '供应商', '03': '客户兼供应商' };
    // jsfs 码值老库无字典。实测 01 的 45 家客户账期全部为 0 天，03 的 6 家里 3 家有 60 天账期，
    // 且应付流水里 03 客户出现率远高于 01 —— 据此只能标"现款/账期"，不硬给业务名。
    const PAYMENT_LABEL: Record<string, string> = { '01': '现款（账期 0 天）', '02': '码值 02（未识别）', '03': '账期结算' };

    return {
      items: rows.rows.map((c) => {
        const rev = revMap.get(c.code);
        const reviewed = rev?.newLimit !== undefined ? round2(rev.newLimit) : null;
        return {
          id: c.code,
          customerCode: c.code,
          customerName: c.short_name || c.full_name || c.code,
          customerFullName: c.full_name,
          category: c.category,
          categoryLabel: CATEGORY_LABEL[c.category] ?? c.category,
          regionCode: c.region_code,
          currency: c.currency,
          taxRate: round2(Number(c.tax_rate ?? 0)),
          paymentCode: c.payment_code,
          paymentLabel: PAYMENT_LABEL[c.payment_code] ?? `码值 ${c.payment_code}`,
          settleDays: Number(c.settle_days ?? 0),
          maxStopDays: Number(c.max_stop_days ?? 0),
          creditLimit: round2(Number(c.credit_limit ?? 0)),
          reviewedLimit: reviewed,
          effectiveLimit: round2(reviewed ?? Number(c.credit_limit ?? 0)),
          reviewStatus: rev ? (rev.decision ?? 'pending') : 'not_reviewed',
          reviewedAt: rev?.reviewedAt ? String(rev.reviewedAt).slice(0, 10) : '',
          hasTaxNo: Boolean(c.tax_no),
          salesman: c.salesman,
          updatedAt: (c.updated_at ?? '').slice(0, 10),
        };
      }),
      total: Number(totalR.rows[0]?.n ?? 0), page, pageSize,
      summary: {
        customers: Number(sm?.cust ?? 0),
        cashCustomers: Number(sm?.cash ?? 0),
        termCustomers: Number(sm?.term ?? 0),
        mixedCustomers: Number(sm?.mixed ?? 0),
        withCredit: Number(sm?.with_credit ?? 0),
        withTaxNo: Number(sm?.with_taxno ?? 0),
        maxStopDayValues: sm?.stop_values ?? '',
        partners: {
          total: Number(pm?.total ?? 0),
          pureCustomers: Number(pm?.cust ?? 0),
          pureSuppliers: Number(pm?.sup ?? 0),
          both: Number(pm?.both ?? 0),
        },
      },
      filters: { view, keyword: keyword || null },
      note: '客户与供应商登记在同一份档案里：572 条记录中纯供应商 521 条，真实客户只有 '
        + `${Number((pm?.cust ?? '0')) + Number((pm?.both ?? '0'))} 家（khlb=01 纯客户 + khlb=03 兼有）。`
        + '信用额度全部为 0，等于现有数据没有授信管理；结算方式的代码没有对照字典，按账期天数佐证标注，不硬给业务名。'
        + '应收账本不存在（只有应付余额与应付期间账本），本页不给"客户欠款"。',
    };
  });

  routes.set('POST customer-credit/review', async (input) => {
    const b = bodyOf(input);
    const customerCode = need(str(b.customerCode), 'customerCode');
    const decision = need(str(b.decision), 'decision');
    if (!['approve', 'reject'].includes(decision)) {
      throw pageFail('INVALID_DECISION', 'decision 只能是 approve/reject', 400);
    }
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.pubkhxx' and doc->>'khdm'=$2`,
      [currentTenantId(), customerCode]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('CUSTOMER_NOT_FOUND', `客户 ${customerCode} 不存在`, 404);
    const store = storeOf();
    const doc = {
      customerCode, decision,
      newLimit: round2(n(b.newLimit)),
      reason: str(b.reason) ?? '',
      reviewedAt: new Date().toISOString(), reviewedBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.pubkhxx', key: customerCode },
    };
    await store.put(KIND_CREDIT_REVIEW, customerCode, doc);
    return { id: customerCode, ...doc };
  });

  // ── 客户工程确认（wlmz 按客户）────────────────────────
  /**
   * 客户产品工程档案（customer-engineering）
   *
   * 数据源 wlmz（905 条，与 specEntry 同表不同视角：这里看客户/产品/模具/附件，那边看几何尺寸）。
   *
   * 2026-12-04 修正（原映射字段全错位）：
   *   ① 原来把 `khcpmc`（客户产品名称）当 customerName —— 结果"客户名"显示成"封盖式边条"这种产品名。
   *      真正的客户名要按 khdm 去 pubkhxx 取（khjc 简称 / khqc 全称），实测 905 条客户代码
   *      在 pubkhxx 里 0 条悬空，可以 100% 补上；wlmz.khmc 自己只有 64.4% 有值。
   *   ② 原来把 `mjdm`（模具代码，实测 0% 有值）当 bomRevisionId/Code —— 那不是 BOM 版本，且全空。
   *      真实可用的模具标识是 `khmjbh`（客户模具编号，76.6% 有值）。
   *   ③ 补上附件存在性：pdfFileName 638 / picFileName 842 / cutFileName 421 / voucherFileName，
   *      以及 firstSbdm 首选设备 887。文件本身不在库里，只给"有没有"。
   */
  const custEng = async (input: unknown) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = str(query?.keyword)?.trim() ?? '';
    const customerCode = str(query?.customerCode) ?? '';
    // all=全部 / no-mold=缺客户模具编号 / no-pdf=缺产品 PDF / no-device=缺首选设备
    const view = ['no-mold', 'no-pdf', 'no-device'].includes(String(query?.view ?? ''))
      ? String(query?.view)
      : 'all';
    const tenantId = currentTenantId();
    const kw = keyword ? `%${keyword}%` : null;

    const base = `
      with w as (
        select btrim(coalesce(doc->>'wlxh','')) wlxh,
               coalesce(doc->>'wlmc','') material_name,
               coalesce(doc->>'khdm','') khdm,
               coalesce(doc->>'khmc','') legacy_customer,
               coalesce(doc->>'khcpmc','') product_name,
               coalesce(doc->>'khcpbm','') product_code,
               coalesce(doc->>'khmjbh','') customer_mold_no,
               coalesce(doc->>'mjsize','') mold_size,
               -- 2026-12-05：wlmz 没有 clcz（那是 wlPmNo 的键），型材材质在 t_bjcz（6063 / 6082，565/905 有值）
               coalesce(nullif(doc->>'clcz',''), doc->>'t_bjcz', '') material,
               coalesce(doc->>'iColor','') color,
               coalesce(nullif(doc->>'mz','')::numeric,0) film_thickness,
               coalesce(nullif(doc->>'produceLength','')::numeric,0) prod_length,
               coalesce(nullif(doc->>'fixLength','')::numeric,0) fix_length,
               coalesce(doc->>'firstSbdm','') first_device,
               coalesce(doc->>'secondSbdm','') second_device,
               coalesce(doc->>'iState','') state,
               coalesce(doc->>'endupdate','') updated_at,
               coalesce(doc->>'pdfFileName','') pdf_file,
               coalesce(doc->>'picFileName','') pic_file,
               coalesce(doc->>'cutFileName','') cut_file,
               coalesce(doc->>'voucherFileName','') voucher_file
          from records_data where tenant_id=$1 and kind='legacy.full.wlmz'
      ), j as (
        select w.*, coalesce(b.doc->>'khjc', b.doc->>'khqc', w.legacy_customer) customer_name,
               coalesce(b.doc->>'khqc','') customer_full_name
          from w
          left join records_data b on b.tenant_id=$1 and b.kind='legacy.full.pubkhxx'
               and coalesce(b.doc->>'khdm','') = w.khdm
      )`;

    const where = `where ($2::text = '' or j.khdm = $2::text)
        and ($3::text is null or j.wlxh ilike $3::text or j.product_name ilike $3::text
             or j.product_code ilike $3::text or j.customer_mold_no ilike $3::text)
        and ( $4::text = 'all'
           or ($4::text = 'no-mold'   and j.customer_mold_no = '')
           or ($4::text = 'no-pdf'    and j.pdf_file = '')
           or ($4::text = 'no-device' and j.first_device = '') )`;

    const rows = await pool.query<Record<string, string>>(
      `${base} select * from j ${where} order by j.wlxh limit $5 offset $6`,
      [tenantId, customerCode, kw, view, pageSize, (page - 1) * pageSize]);
    const totalR = await pool.query<{ c: string }>(
      `${base} select count(*)::text c from j ${where}`, [tenantId, customerCode, kw, view]);
    const sumR = await pool.query<{ n: string; cust: string; with_mold: string; with_pdf: string;
      with_pic: string; with_cut: string; with_device: string }>(
      `select count(*)::text n,
              count(distinct coalesce(doc->>'khdm',''))::text cust,
              count(*) filter (where coalesce(doc->>'khmjbh','')<>'')::text with_mold,
              count(*) filter (where coalesce(doc->>'pdfFileName','')<>'')::text with_pdf,
              count(*) filter (where coalesce(doc->>'picFileName','')<>'')::text with_pic,
              count(*) filter (where coalesce(doc->>'cutFileName','')<>'')::text with_cut,
              count(*) filter (where coalesce(doc->>'firstSbdm','')<>'')::text with_device
         from records_data where tenant_id=$1 and kind='legacy.full.wlmz'`, [tenantId]);
    const sm = sumR.rows[0];

    // 客户下拉：36 个客户，取 pubkhxx 里的名字
    const custs = await pool.query<{ code: string; name: string }>(
      `select distinct coalesce(w.doc->>'khdm','') code,
              coalesce(b.doc->>'khjc', b.doc->>'khqc', '') name
         from records_data w
         left join records_data b on b.tenant_id=$1 and b.kind='legacy.full.pubkhxx'
              and coalesce(b.doc->>'khdm','') = coalesce(w.doc->>'khdm','')
        where w.tenant_id=$1 and w.kind='legacy.full.wlmz' and coalesce(w.doc->>'khdm','') <> ''
        order by 1`, [tenantId]);

    return {
      items: rows.rows.map((w) => ({
        id: w.wlxh,
        materialCode: w.wlxh,
        materialName: w.material_name,
        customerCode: w.khdm,
        customerName: w.customer_name ?? '',
        customerFullName: w.customer_full_name ?? '',
        productName: w.product_name,
        productCode: w.product_code,
        customerMoldNo: w.customer_mold_no,
        moldSize: w.mold_size,
        material: w.material,
        color: w.color,
        filmThickness: round2(Number(w.film_thickness ?? 0)),
        produceLength: round2(Number(w.prod_length ?? 0)),
        fixLength: round2(Number(w.fix_length ?? 0)),
        firstDevice: w.first_device,
        secondDevice: w.second_device,
        state: w.state,
        updatedAt: (w.updated_at ?? '').slice(0, 10),
        files: {
          pdf: Boolean(w.pdf_file),
          picture: Boolean(w.pic_file),
          cutting: Boolean(w.cut_file),
          voucher: Boolean(w.voucher_file),
        },
      })),
      total: Number(totalR.rows[0]?.c ?? 0), page, pageSize,
      summary: {
        products: Number(sm?.n ?? 0),
        customers: Number(sm?.cust ?? 0),
        withMoldNo: Number(sm?.with_mold ?? 0),
        withPdf: Number(sm?.with_pdf ?? 0),
        withPicture: Number(sm?.with_pic ?? 0),
        withCutting: Number(sm?.with_cut ?? 0),
        withDevice: Number(sm?.with_device ?? 0),
      },
      customers: custs.rows.map((c) => ({ code: c.code, name: c.name || c.code })),
      filters: { view, keyword: keyword || null, customerCode: customerCode || null },
      note: '客户名取 pubkhxx（905 条客户代码 0 条悬空）；客户模具编号取 khmjbh（76.6% 有值），'
        + '不是全空的 mjdm。附件只报有无，文件本体不在库里。',
    };
  };
  routes.set('GET customer-engineering', custEng);
  routes.set('GET customer-engineering/list', custEng);

  // ── 派工承诺（生产按工序×人）──────────────────────────
  routes.set('GET dispatch-commitments', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const tenantId = currentTenantId();
    const kw = str(query?.keyword);
    const r = await pool.query<{ gydm: string; workers: string; kg: string; cnt: string; last: string }>(
      `select coalesce(doc->>'gydm','') gydm, max(coalesce(doc->>'workers','')) workers,
              coalesce(sum(nullif(doc->>'weight','')::numeric),0)::text kg,
              count(*)::text cnt, max(coalesce(doc->>'finishDate','')) last
         from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
          ${kw ? "and (coalesce(doc->>'gydm','') ilike $2 or coalesce(doc->>'workers','') ilike $2)" : ''}
        group by 1 order by 5 desc limit $${kw ? 3 : 2} offset $${kw ? 4 : 3}`,
      kw ? [tenantId, `%${kw}%`, pageSize, (page - 1) * pageSize] : [tenantId, pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'gydm',''))::text c from records_data
        where tenant_id=$1 and kind='legacy.full.produceFinishDetails'`, [tenantId]);
    return {
      items: r.rows.map((x) => ({
        id: `DC-${x.gydm}`,
        dispatchNo: `DC-${x.gydm}`,
        resourceId: x.gydm,
        resourceName: `工序 ${x.gydm}`,
        quantity: round2(Number(x.kg)),
        unit: 'kg',
        operator: x.workers,
        status: 'committed',
        recordCount: Number(x.cnt),
        committedAt: x.last,
      })),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      note: '现有数据没有派工承诺表；按工序聚合完工量作为承诺基线',
    };
  });

  return routes;
}
