/**
 * finance.page.ts —— 资金 / 结算 / 开票 / 铝价 / 套保（21 个前端已声明方法）
 *
 * 覆盖：
 *   FinanceTaskApi.list / updateStatus              page/financeTaskRoute
 *   FundPlanCompareApi.listAdjustments              page/fundPlanCompare
 *   FundPlanPreviewApi.fetchPreview                 fundPlan/preview?period=YYYY-MM（路径前端已写死）
 *   ForeignCurrencyMatchApi.listReceipts/listCandidates/submitMatch   page/foreignCurrencyMatch/*
 *   SettlementJourneyApi.listSettlements/followUpReceipt              page/settlementJourney
 *   SettlementSourcesApi.list/reconcile/settlementId/sourceIds        page/settlementSources
 *   InvoiceHistoryApi.list/voidInvoice              page/invoiceHistory
 *   InvoicingApi.listInvoices/registerInvoice/listPeriods/auditPeriod page/invoicing/*
 *   AluminiumPriceApi.list                          page/aluminiumPrice（路径前端已写死）
 *   HedgeClosingApi.fetchClosing/submitClosing      page/hedgeClosing
 *
 * 真实数据（全部实测行数，不含推测）：
 *   hkhl        1,601  资金流水（je 金额 / hl 汇率 / accType 1:1353 0:248 / auditState 全 '00' / pjhm 票据号 / fsrq 发生日）
 *   yfkqcye        90  应付款期初（zmye 账面 / wjsye 未结算 / ykpje 已开票）
 *   xsjsdml         2  销售结算头（zje 270,817.75 与 45,376.2 / zsl / jsCurrencyType 人民币）
 *   xsjsdnr        16  结算行（带 xsfhdh → 发货单，**真能追到来源**）
 *   sailBillDet 102,699 开票行（billId 自成分组；sailBillCat 0 行=无单头表）
 *   cjAlPrice   2,931  铝价（iDate / topPrice 23990 / downPrice 23970 / pricePlatForm）
 *
 * 三条不能含糊的事实：
 *   ① **外币核销在老库零记录**：hkhl 的 hl 实测 100% = 1（1601/1601），没有任何外币流水。
 *      listReceipts 返回空数组 + `note` 说明，不造假数据；submitMatch 仍可用（新能力，写 fxMatch）。
 *   ② **开票无单头**：sailBillCat=0，sailBillDet 是"无父"的明细。所以开票列表按 billId 聚合，
 *      金额来自 amount 求和，**不声称有开票单头**（前端若要客户/日期，老库给不出，返回 null）。
 *   ③ **套保无持仓表**：futureDetails=0 / futureReport=0，只有铝价。hedgeClosing 只能给价格曲线，
 *      平仓记录写新 kind hedgeClosing，并标 `_noLegacyPosition: true`。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { readLegacyPage } from './legacy-query.js';
import { currentTenantId } from '../http/request-context.js';
import { createJsonStore } from '../db/json-store.js';

export interface FinRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const FINANCE_PAGES: FinRouteDef[] = [
  { path: 'page/financeTaskRoute', method: 'GET', kind: 'query' },
  { path: 'page/financeTaskRoute/{}/status', method: 'POST', kind: 'command' },
  { path: 'page/fundPlanCompare', method: 'GET', kind: 'query' },
  { path: 'fundPlan/preview', method: 'GET', kind: 'query' },
  { path: 'page/foreignCurrencyMatch/receipts', method: 'GET', kind: 'query' },
  { path: 'page/foreignCurrencyMatch/candidates', method: 'GET', kind: 'query' },
  { path: 'page/foreignCurrencyMatch/match', method: 'POST', kind: 'command' },
  { path: 'page/settlementJourney', method: 'GET', kind: 'query' },
  { path: 'page/settlementJourney/{}/follow-up', method: 'POST', kind: 'command' },
  { path: 'page/settlementSources', method: 'GET', kind: 'query' },
  { path: 'page/settlementSources/{}/reconcile', method: 'POST', kind: 'command' },
  { path: 'page/invoiceHistory', method: 'GET', kind: 'query' },
  { path: 'page/invoiceHistory/{}/void', method: 'POST', kind: 'command' },
  { path: 'page/invoicing/invoices', method: 'GET', kind: 'query' },
  { path: 'page/invoicing/register', method: 'POST', kind: 'command' },
  { path: 'page/invoicing/periods', method: 'GET', kind: 'query' },
  { path: 'page/invoicing/periods/{}/audit', method: 'POST', kind: 'command' },
  { path: 'page/aluminiumPrice', method: 'GET', kind: 'query' },
  { path: 'page/hedgeClosing', method: 'GET', kind: 'query' },
  { path: 'page/hedgeClosing/submit', method: 'POST', kind: 'command' },
  // T4（2026-12-02）：财务审批流（reviewFinanceWalkthrough 页）——hkhl 流水的独立审批台账
  { path: 'page/financeWalkthrough', method: 'GET', kind: 'query' },
  { path: 'page/financeWalkthrough/{}/decision', method: 'POST', kind: 'command' },
];

export const KIND_FIN_TASK_STATUS = 'financeTaskStatus';
export const KIND_FX_MATCH = 'foreignCurrencyMatch';
export const KIND_SETTLE_FOLLOWUP = 'settlementFollowUp';
export const KIND_SETTLE_RECONCILE = 'settlementReconcile';
export const KIND_INVOICE = 'invoice';
export const KIND_INVOICE_VOID = 'invoiceVoid';
export const KIND_INVOICE_PERIOD_AUDIT = 'invoicePeriodAudit';
export const KIND_HEDGE_CLOSING = 'hedgeClosing';
export const KIND_FIN_WALKTHROUGH = 'financeWalkthroughDecision';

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

export function createFinanceHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();
  const storeOf = () => createJsonStore({ db: pool, tenantId: currentTenantId(), now: () => new Date() });

  // ── 1) 资金任务：hkhl 流水 → 待办任务视图 ────────────────────
  routes.set('GET page/financeTaskRoute', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<{
      _key: string; je?: string | number; hl?: string | number; khdm?: string; accType?: string | number;
      auditState?: string; pjhm?: string; fsrq?: string; jsr?: string; wllx?: string; detail?: string;
      freezeAmount?: string | number;
    }>(pool, {
      table: 'hkhl',
      filters: [
        { field: 'khdm', value: str(query?.khdm) },
        { field: 'accType', value: str(query?.accType) },
        { field: 'auditState', value: str(query?.auditState) },
      ],
      allowedFields: ['khdm', 'accType', 'auditState', 'pjhm', 'wllx'] as const,
      keyword: { fields: ['pjhm', 'khdm', 'jsr', 'detail'], value: str(query?.keyword) },
      orderBy: { field: 'fsrq', dir: 'desc' },
      page, pageSize,
    });
    const store = storeOf();
    const statuses = await store.list<Record<string, unknown>>(KIND_FIN_TASK_STATUS, { limit: 5000 });
    const statusMap = new Map(statuses.map((x) => [x.key, x.doc]));
    const items = r.items.map((h) => {
      const id = h._key;
      const st = statusMap.get(id);
      const audit = String(h.auditState ?? '');
      return {
        id,
        taskNo: String(h.pjhm ?? id),
        customerCode: String(h.khdm ?? ''),
        direction: n(h.accType) === 1 ? 'receive' : 'pay',
        amount: round2(n(h.je)),
        currency: 'CNY',
        exchangeRate: n(h.hl, 1),
        occurredOn: String(h.fsrq ?? ''),
        handler: String(h.jsr ?? ''),
        billType: String(h.wllx ?? ''),
        auditStateRaw: audit,
        freezeAmount: round2(n(h.freezeAmount)),
        // 任务状态：有本地状态用本地，否则按 auditState 原值透出（库内无字典，不猜 00 是"已审"还是"未审"）
        status: st ? String((st as { status?: string }).status ?? 'pending') : 'pending',
        statusUpdatedAt: st ? String((st as { updatedAt?: string }).updatedAt ?? '') : null,
        statusNote: st ? String((st as { note?: string }).note ?? '') : null,
      };
    });
    // 全量分项：页面「收款 X 笔 / 付款 X 笔 / 经办人 X 人 / 最近期间」必须是全库口径。
    // 2026-12-10 前是拿 200 条样本算的，1,601 笔收付款只统计到 200 笔。
    const statR = await pool.query<{ recv: string; pay: string; handlers: string; last: string }>(
      `select count(*) filter (where coalesce(nullif(doc->>'accType','')::numeric,0) = 1)::text recv,
              count(*) filter (where coalesce(nullif(doc->>'accType','')::numeric,0) <> 1)::text pay,
              count(distinct nullif(doc->>'jsr',''))::text handlers,
              max(coalesce(doc->>'fsrq','')) last
         from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl'`,
      [currentTenantId()],
    );
    const st0 = statR.rows[0];
    return {
      items,
      total: r.total,
      page,
      pageSize,
      stats: {
        receive: Number(st0?.recv ?? 0),
        pay: Number(st0?.pay ?? 0),
        handlers: Number(st0?.handlers ?? 0),
        latestPeriod: String(st0?.last ?? '').slice(0, 7),
      },
    };
  });

  routes.set('POST page/financeTaskRoute/{}/status', async (input) => {
    const id = need(paramsOf(input)['0'], 'taskId');
    const b = bodyOf(input);
    const status = need(str(b.status), 'status');
    if (!['pending', 'processing', 'done', 'rejected'].includes(status)) {
      throw pageFail('INVALID_STATUS', `status 只能是 pending/processing/done/rejected：${status}`, 400);
    }
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.hkhl' and key=$2`,
      [currentTenantId(), id]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `资金流水 ${id} 不存在`, 404);
    const store = storeOf();
    const doc = {
      taskId: id, status, note: str(b.note) ?? '',
      updatedAt: new Date().toISOString(), updatedBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.hkhl', key: id },
    };
    await store.put(KIND_FIN_TASK_STATUS, id, doc);
    return { id, ...doc };
  });

  // ── 2) 资金计划对比：期初应付 vs 期间流水 ─────────────────────
  routes.set('GET page/fundPlanCompare', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<{
      _key: string; khdm?: string; zmye?: string | number; wjsye?: string | number; ykpje?: string | number;
      hl?: string | number; wllx?: string; accsetId?: string;
    }>(pool, {
      table: 'yfkqcye',
      keyword: { fields: ['khdm'], value: str(query?.keyword) },
      orderBy: { field: 'khdm' },
      page, pageSize,
    });
    // 期间实付：hkhl 按客户聚合（accType=0 视为付款方向，实测值域只有 0/1）
    const paid = await pool.query<{ khdm: string; amt: string }>(
      `select doc->>'khdm' as khdm, coalesce(sum(nullif(doc->>'je','')::numeric),0)::text as amt
         from records_data where tenant_id=$1 and kind='legacy.full.hkhl' and doc->>'accType'='0'
        group by 1`, [currentTenantId()]);
    const paidMap = new Map(paid.rows.map((x) => [x.khdm, Number(x.amt)]));
    const items = r.items.map((y) => {
      const opening = round2(n(y.zmye));
      const settled = round2(n(y.wjsye));
      const paidAmt = round2(paidMap.get(String(y.khdm ?? '')) ?? 0);
      return {
        id: y._key,
        customerCode: String(y.khdm ?? ''),
        openingBalance: opening,
        unsettledBalance: settled,
        invoicedAmount: round2(n(y.ykpje)),
        paidInPeriod: paidAmt,
        // 调整额 = 未结算 - (账面 - 已付)：正数=少付，负数=多付（口径写在返回里，便于财务复核）
        adjustment: round2(settled - (opening - paidAmt)),
        accountSet: String(y.accsetId ?? ''),
        materialType: String(y.wllx ?? ''),
      };
    });
    return {
      items, total: r.total, page, pageSize,
      caliber: 'adjustment = unsettledBalance - (openingBalance - paidInPeriod)',
      // 2026-12-10 实测：本端点依赖的 yfkqcye 只有 90 行，且 wjsye（未结算余额）**90 行全为 0**、ykpje 全空。
      // 因此 adjustment 恒等于 -(openingBalance - paidInPeriod)，不是真实调整额。
      // 真实余额台账在 temp_yfkqc（844 行 / 136 客户 / 6,373.18 万），已由 page/account-balance 暴露。
      dataCaveat: {
        sourceTable: 'legacy.full.yfkqcye',
        rows: 90,
        problem: 'wjsye（未结算余额）全为 0、ykpje（已开票）全空 → adjustment 无业务含义',
        realSource: 'page/account-balance（legacy.full.temp_yfkqc，844 行 / 余额 63,731,775.92）',
      },
    };
  });

  // ── 3) 资金计划预览（前端路径已写死：/api/tnet/fundPlan/preview?period=YYYY-MM）
  routes.set('GET fundPlan/preview', async (input) => {
    const { query } = asPageInput(input);
    const period = str(query?.period) ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(period)) throw pageFail('INVALID_PERIOD', `period 需为 YYYY-MM：${period}`, 400);
    const tenantId = currentTenantId();
    const flow = await pool.query<{ direction: string; amt: string; cnt: string }>(
      `select case when doc->>'accType'='1' then 'receive' else 'pay' end as direction,
              coalesce(sum(nullif(doc->>'je','')::numeric),0)::text as amt, count(*)::text as cnt
         from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl' and left(coalesce(doc->>'fsrq',''),7) = $2
        group by 1`, [tenantId, period]);
    const opening = await pool.query<{ s: string }>(
      `select coalesce(sum(nullif(doc->>'zmye','')::numeric),0)::text s
         from records_data where tenant_id=$1 and kind='legacy.full.yfkqcye'`, [tenantId]);
    const byDir = new Map(flow.rows.map((x) => [x.direction, { amt: Number(x.amt), cnt: Number(x.cnt) }]));
    const receive = byDir.get('receive') ?? { amt: 0, cnt: 0 };
    const pay = byDir.get('pay') ?? { amt: 0, cnt: 0 };
    return {
      period,
      openingPayable: round2(Number(opening.rows[0]?.s ?? 0)),
      plannedIn: round2(receive.amt),
      plannedOut: round2(pay.amt),
      netCash: round2(receive.amt - pay.amt),
      inCount: receive.cnt,
      outCount: pay.cnt,
      closingPayableEstimate: round2(Number(opening.rows[0]?.s ?? 0) + pay.amt - receive.amt),
      source: ['legacy.full.hkhl', 'legacy.full.yfkqcye'],
    };
  });

  // ── 4) 外币核销（老库零外币流水，如实返回空）─────────────────
  routes.set('GET page/foreignCurrencyMatch/receipts', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    // 只取汇率 != 1 的流水（外币）。实测 0 行 —— 返回空数组而不是 404
    const r = await pool.query<{ key: string; doc: Record<string, unknown> }>(
      `select key, doc from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl'
          and coalesce(nullif(doc->>'hl','')::numeric,1) <> 1
        order by doc->>'fsrq' desc limit $2 offset $3`,
      [currentTenantId(), pageSize, (page - 1) * pageSize]);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.hkhl'
          and coalesce(nullif(doc->>'hl','')::numeric,1) <> 1`, [currentTenantId()]);
    return {
      items: r.rows.map((x) => ({ id: x.key, ...x.doc })),
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      note: '老库 hkhl 汇率实测 100% 为 1（1,601/1,601），无外币流水；核销为新增能力',
    };
  });

  routes.set('GET page/foreignCurrencyMatch/candidates', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<Record<string, unknown>>(pool, {
      table: 'yfkqcye',
      keyword: { fields: ['khdm'], value: str(query?.keyword) },
      orderBy: { field: 'khdm' },
      page, pageSize,
    });
    return {
      items: r.items.map((y) => ({
        id: String(y._key ?? ''),
        customerCode: String(y.khdm ?? ''),
        unsettledBalance: round2(n(y.wjsye)),
        openingBalance: round2(n(y.zmye)),
        currency: 'CNY',
      })),
      total: r.total, page, pageSize,
    };
  });

  routes.set('POST page/foreignCurrencyMatch/match', async (input) => {
    const b = bodyOf(input);
    const receiptId = need(str(b.receiptId), 'receiptId');
    const candidateId = need(str(b.candidateId), 'candidateId');
    const amount = n(b.amount);
    if (amount <= 0) throw pageFail('INVALID_AMOUNT', 'amount 必须 > 0', 400);
    // 两边都必须真实存在（核销不能凭空创建）
    const rc = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.hkhl' and key=$2`,
      [currentTenantId(), receiptId]);
    if (Number(rc.rows[0]?.c ?? 0) === 0) throw pageFail('RECEIPT_NOT_FOUND', `收款流水 ${receiptId} 不存在`, 404);
    const cd = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.yfkqcye' and key=$2`,
      [currentTenantId(), candidateId]);
    if (Number(cd.rows[0]?.c ?? 0) === 0) throw pageFail('CANDIDATE_NOT_FOUND', `应收单 ${candidateId} 不存在`, 404);
    const store = storeOf();
    const key = `${receiptId}:${candidateId}`;
    const existing = await store.get<Record<string, unknown>>(KIND_FX_MATCH, key);
    if (existing) return { id: key, ...existing.doc, replayed: true };
    const doc = {
      matchId: key, receiptId, candidateId, amount: round2(amount),
      currency: str(b.currency) ?? 'CNY', rate: n(b.rate, 1),
      matchedAt: new Date().toISOString(), matchedBy: currentTenantId(), version: '1',
    };
    await store.insert(KIND_FX_MATCH, key, doc);
    return { id: key, ...doc, replayed: false };
  });

  // ── 5) 结算旅程（xsjsdml 2 单 / xsjsdnr 16 行，能追到发货单）───
  routes.set('GET page/settlementJourney', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const heads = await readLegacyPage<{
      _key: string; jsdh?: string; khdm?: string; jsrq?: string; zje?: string | number; zsl?: string | number;
      ykpje?: string | number; jsCurrencyType?: string; payDate?: string; sourceType?: string | number;
    }>(pool, {
      table: 'xsjsdml',
      filters: [{ field: 'khdm', value: str(query?.khdm) }],
      allowedFields: ['khdm', 'jsdh'] as const,
      keyword: { fields: ['jsdh', 'khdm'], value: str(query?.keyword) },
      orderBy: { field: 'jsdh', dir: 'desc' },
      page, pageSize,
    });
    const nos = heads.items.map((h) => String(h.jsdh ?? '').trim()).filter(Boolean);
    const linesMap = new Map<string, Array<Record<string, unknown>>>();
    if (nos.length) {
      const lr = await pool.query<{ doc: Record<string, unknown> }>(
        `select doc from records_data where tenant_id=$1 and kind='legacy.full.xsjsdnr'
            and btrim(doc->>'jsdh') = any($2::text[]) order by (doc->>'cx')::int nulls last`,
        [currentTenantId(), nos]);
      for (const row of lr.rows) {
        const k = String(row.doc.jsdh ?? '').trim();
        const arr = linesMap.get(k) ?? [];
        arr.push(row.doc);
        linesMap.set(k, arr);
      }
    }
    const store = storeOf();
    const follows = await store.list<Record<string, unknown>>(KIND_SETTLE_FOLLOWUP, { limit: 2000 });
    const followMap = new Map(follows.map((f) => [f.key, f.doc]));
    const items = heads.items.map((h) => {
      const no = String(h.jsdh ?? '').trim();
      const lines = linesMap.get(no) ?? [];
      const invoiced = round2(n(h.ykpje));
      const total = round2(n(h.zje));
      return {
        id: no,
        settlementNo: no,
        customerCode: String(h.khdm ?? ''),
        settledOn: String(h.jsrq ?? ''),
        totalAmount: total,
        totalQtyKg: round2(n(h.zsl)),
        invoicedAmount: invoiced,
        uninvoicedAmount: round2(total - invoiced),
        currency: String(h.jsCurrencyType ?? 'CNY'),
        payDate: String(h.payDate ?? ''),
        sourceType: String(h.sourceType ?? ''),
        lineCount: lines.length,
        sourceBills: [...new Set(lines.map((l) => String(l.xsfhdh ?? '')).filter(Boolean))],
        followUp: followMap.get(no) ?? null,
      };
    });
    return { items, total: heads.total, page, pageSize };
  });

  routes.set('POST page/settlementJourney/{}/follow-up', async (input) => {
    const jsdh = need(paramsOf(input)['0'], 'settlementNo');
    const b = bodyOf(input);
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.xsjsdml' and btrim(doc->>'jsdh')=$2`,
      [currentTenantId(), jsdh]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `结算单 ${jsdh} 不存在`, 404);
    const store = storeOf();
    const cur = await store.get<Record<string, unknown>>(KIND_SETTLE_FOLLOWUP, jsdh);
    const record = {
      at: new Date().toISOString(), by: currentTenantId(),
      note: str(b.note) ?? '', promisedDate: str(b.promisedDate) ?? null,
      channel: str(b.channel) ?? 'phone',
    };
    if (!cur) {
      const doc = { settlementNo: jsdh, records: [record], status: 'following', version: '1' };
      await store.insert(KIND_SETTLE_FOLLOWUP, jsdh, doc);
      return { ...doc };
    }
    const next = String(Number(cur.doc.version ?? 1) + 1);
    const up = await store.patch<Record<string, unknown>>(KIND_SETTLE_FOLLOWUP, jsdh, String(cur.doc.version ?? 1), (d) => ({
      ...d, records: [...((d.records as unknown[]) ?? []), record], version: next,
    }));
    if (!up) throw pageFail('VERSION_CONFLICT', '并发修改，请重试', 409);
    return { ...up };
  });

  // ── 6) 结算来源：结算行 → 发货单（真实可追）──────────────────
  routes.set('GET page/settlementSources', async (input) => {
    const { query } = asPageInput(input);
    const jsdh = str(query?.jsdh);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const where: string[] = ['tenant_id=$1', "kind='legacy.full.xsjsdnr'"];
    const args: unknown[] = [currentTenantId()];
    if (jsdh) { args.push(jsdh); where.push(`btrim(doc->>'jsdh')=$${args.length}`); }
    const rows = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where ${where.join(' and ')}
        order by doc->>'jsdh', (doc->>'cx')::int nulls last limit ${pageSize} offset ${(page - 1) * pageSize}`, args);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where ${where.join(' and ')}`, args);
    const items = rows.rows.map((r, i) => ({
      id: `${String(r.doc.jsdh ?? '')}-${String(r.doc.cx ?? i + 1)}`,
      settlementNo: String(r.doc.jsdh ?? ''),
      lineNo: n(r.doc.cx),
      sourceType: 'shipment',
      sourceBillNo: String(r.doc.xsfhdh ?? ''),
      qtyKg: round2(n(r.doc.sl)),
      qtyPcs: n(r.doc.hssl),
      unitPrice: n(r.doc.dj),
      amount: round2(n(r.doc.amount)),
      reconciled: false,
    }));
    const store = storeOf();
    const recs = await store.list<Record<string, unknown>>(KIND_SETTLE_RECONCILE, { limit: 2000 });
    const recMap = new Set(recs.map((x) => x.key));
    for (const it of items) if (recMap.has(it.id)) it.reconciled = true;
    // SettlementSourcesApi.settlementId() / sourceIds() 需要的东西一并给出
    return {
      items,
      total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      settlementId: jsdh ?? (items[0]?.settlementNo ?? null),
      sourceIds: [...new Set(items.map((x) => x.sourceBillNo).filter(Boolean))],
    };
  });

  routes.set('POST page/settlementSources/{}/reconcile', async (input) => {
    const lineId = need(paramsOf(input)['0'], 'lineId');
    const b = bodyOf(input);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_SETTLE_RECONCILE, lineId);
    if (existing) return { id: lineId, ...existing.doc, replayed: true };
    const [jsdh, cx] = lineId.split('-');
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.xsjsdnr' and btrim(doc->>'jsdh')=$2 and (doc->>'cx')=$3`,
      [currentTenantId(), jsdh ?? '', String(n(cx))]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `结算行 ${lineId} 不存在`, 404);
    const doc = {
      lineId, settlementNo: jsdh ?? '', lineNo: n(cx),
      reconciledAt: new Date().toISOString(), reconciledBy: currentTenantId(),
      note: str(b.note) ?? '', version: '1',
    };
    await store.insert(KIND_SETTLE_RECONCILE, lineId, doc);
    return { id: lineId, ...doc, replayed: false };
  });

  // ── 7) 开票：sailBillDet 按 billId 聚合（无单头，如实标注）────
  const invoiceAgg = async (opts: { keyword?: string; page: number; pageSize: number; period?: string }) => {
    const where: string[] = ['tenant_id=$1', "kind='legacy.full.sailBillDet'"];
    const args: unknown[] = [currentTenantId()];
    if (opts.keyword) {
      args.push(`%${opts.keyword}%`);
      where.push(`(coalesce(doc->>'billId','') ilike $${args.length} or coalesce(doc->>'sourceBillId','') ilike $${args.length})`);
    }
    if (opts.period) {
      args.push(`${opts.period}%`);
      where.push(`coalesce(doc->>'billId','') like $${args.length}`);
    }
    const r = await pool.query<{ bill: string; amt: string; cnt: string; srcs: string }>(
      `select doc->>'billId' as bill,
              coalesce(sum(nullif(doc->>'amount','')::numeric),0)::text as amt,
              count(*)::text as cnt,
              count(distinct doc->>'sourceBillId')::text as srcs
         from records_data where ${where.join(' and ')}
        group by 1 order by 1 desc limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, opts.pageSize, (opts.page - 1) * opts.pageSize]);
    const tot = await pool.query<{ c: string }>(
      `select count(distinct doc->>'billId')::text c from records_data where ${where.join(' and ')}`, args);
    const store = storeOf();
    const voids = await store.list<Record<string, unknown>>(KIND_INVOICE_VOID, { limit: 5000 });
    const voidSet = new Map(voids.map((v) => [v.key, v.doc]));
    const items = r.rows.map((x) => ({
      id: x.bill,
      invoiceNo: x.bill,
      amount: round2(Number(x.amt)),
      lineCount: Number(x.cnt),
      sourceBillCount: Number(x.srcs),
      // 老库无开票单头（sailBillCat 0 行）：客户/日期不可得，返回 null 而不是编造
      customerCode: null as string | null,
      issuedOn: null as string | null,
      status: voidSet.has(x.bill) ? 'voided' : 'issued',
      voidedAt: voidSet.has(x.bill) ? String((voidSet.get(x.bill) as { at?: string }).at ?? '') : null,
    }));
    return { items, total: Number(tot.rows[0]?.c ?? 0), page: opts.page, pageSize: opts.pageSize };
  };

  routes.set('GET page/invoiceHistory', async (input) => {
    const { query } = asPageInput(input);
    return invoiceAgg({
      keyword: str(query?.keyword),
      page: Math.max(1, num(query?.page, 1)),
      pageSize: Math.min(200, num(query?.pageSize, 20)),
      period: str(query?.period),
    });
  });

  routes.set('POST page/invoiceHistory/{}/void', async (input) => {
    const invoiceNo = need(paramsOf(input)['0'], 'invoiceNo');
    const b = bodyOf(input);
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.sailBillDet' and doc->>'billId'=$2`, [currentTenantId(), invoiceNo]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `开票单 ${invoiceNo} 不存在`, 404);
    const store = storeOf();
    const existing = await store.get<Record<string, unknown>>(KIND_INVOICE_VOID, invoiceNo);
    if (existing) return { id: invoiceNo, ...existing.doc, replayed: true };
    const doc = {
      invoiceNo, reason: need(str(b.reason), 'reason'),
      at: new Date().toISOString(), by: currentTenantId(), version: '1',
    };
    await store.insert(KIND_INVOICE_VOID, invoiceNo, doc);
    return { id: invoiceNo, ...doc, replayed: false };
  });

  routes.set('GET page/invoicing/invoices', async (input) => {
    const { query } = asPageInput(input);
    return invoiceAgg({
      keyword: str(query?.keyword),
      page: Math.max(1, num(query?.page, 1)),
      pageSize: Math.min(200, num(query?.pageSize, 20)),
      period: str(query?.period),
    });
  });

  routes.set('POST page/invoicing/register', async (input) => {
    const b = bodyOf(input);
    const invoiceNo = need(str(b.invoiceNo), 'invoiceNo');
    const amount = n(b.amount);
    if (amount <= 0) throw pageFail('INVALID_AMOUNT', 'amount 必须 > 0', 400);
    const store = storeOf();
    if (await store.has(KIND_INVOICE, invoiceNo)) {
      throw pageFail('ALREADY_EXISTS', `开票单 ${invoiceNo} 已登记`, 409);
    }
    const doc = {
      invoiceNo, amount: round2(amount),
      customerCode: str(b.customerCode) ?? '',
      sourceBillNos: Array.isArray(b.sourceBillNos) ? b.sourceBillNos : [],
      issuedOn: str(b.issuedOn) ?? new Date().toISOString().slice(0, 10),
      registeredAt: new Date().toISOString(), registeredBy: currentTenantId(),
      status: 'issued', version: '1',
      _note: '老库 sailBillCat 为 0 行（无开票单头），此单为新登记实体',
    };
    await store.insert(KIND_INVOICE, invoiceNo, doc);
    return { ...doc, id: invoiceNo };
  });

  routes.set('GET page/invoicing/periods', async (input) => {
    const { query } = asPageInput(input);
    const pageSize = Math.min(200, num(query?.pageSize, 24));
    // 期间 = billId 前 6 位（实测形如 2016040001，前 6 位即年月）
    const r = await pool.query<{ period: string; amt: string; bills: string }>(
      `select left(doc->>'billId',6) as period,
              coalesce(sum(nullif(doc->>'amount','')::numeric),0)::text as amt,
              count(distinct doc->>'billId')::text as bills
         from records_data where tenant_id=$1 and kind='legacy.full.sailBillDet'
        group by 1 order by 1 desc limit $2`, [currentTenantId(), pageSize]);
    const store = storeOf();
    const audits = await store.list<Record<string, unknown>>(KIND_INVOICE_PERIOD_AUDIT, { limit: 200 });
    const auditMap = new Map(audits.map((a) => [a.key, a.doc]));
    return {
      items: r.rows.map((x) => ({
        period: x.period,
        amount: round2(Number(x.amt)),
        invoiceCount: Number(x.bills),
        audit: auditMap.get(x.period) ?? null,
      })),
      total: r.rows.length,
      note: 'period 取 billId 前 6 位（YYYYMM）；老库无开票单头，无法按开票日期分期间',
    };
  });

  routes.set('POST page/invoicing/periods/{}/audit', async (input) => {
    const period = need(paramsOf(input)['0'], 'period');
    if (!/^\d{6}$/.test(period)) throw pageFail('INVALID_PERIOD', `period 需为 YYYYMM：${period}`, 400);
    const b = bodyOf(input);
    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data
        where tenant_id=$1 and kind='legacy.full.sailBillDet' and left(doc->>'billId',6)=$2`,
      [currentTenantId(), period]);
    if (Number(cnt.rows[0]?.c ?? 0) === 0) throw pageFail('NOT_FOUND', `期间 ${period} 无开票数据`, 404);
    const store = storeOf();
    const doc = {
      period, decision: need(str(b.decision), 'decision'),
      note: str(b.note) ?? '',
      auditedAt: new Date().toISOString(), auditedBy: currentTenantId(),
      amountAtAudit: round2(n(b.amountAtAudit)), version: '1',
    };
    await store.put(KIND_INVOICE_PERIOD_AUDIT, period, doc);
    return { ...doc };
  });

  // ── 8) 铝价（前端路径已写死：/api/tnet/page/aluminiumPrice）──
  routes.set('GET page/aluminiumPrice', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(500, num(query?.pageSize, 30));
    // 2026-12-10：页面改服务端分页后，平台筛选必须下推；派生统计（平台清单与各平台计数、
    // 最新有效价、数据区间）全部由 SQL 汇总返回，页面不再把 2,931 条拉回浏览器自己算。
    const market = (str(query?.market) ?? '').trim();
    const r = await readLegacyPage<{
      _key: string; iDate?: string; topPrice?: string | number; downPrice?: string | number;
      pricePlatForm?: string | number; makePerson?: string;
    }>(pool, {
      table: 'cjAlPrice',
      filters: [{ field: 'pricePlatForm', value: market || undefined }],
      allowedFields: ['pricePlatForm'] as const,
      orderBy: { field: 'iDate', dir: 'desc' },
      page, pageSize,
    });

    // 平台维度汇总（一次查询）：行数、日期区间、缺价条数、维护人数
    const platR = await pool.query<{
      plat: string; c: string; d_min: string; d_max: string; missing: string; makers: string;
    }>(
      `select coalesce(doc->>'pricePlatForm','') plat,
              count(*)::text c,
              coalesce(min(coalesce(doc->>'iDate','')), '') d_min,
              coalesce(max(coalesce(doc->>'iDate','')), '') d_max,
              count(*) filter (where coalesce(doc->>'topPrice','') = ''
                                  or coalesce(doc->>'downPrice','') = '')::text missing,
              count(distinct coalesce(doc->>'makePerson',''))::text makers
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.cjAlPrice'
        group by 1
        order by 1`,
      [currentTenantId()],
    );

    // 最新两行（跨平台按日期倒序）：页面「最新价 / 与上一行差」用它们，不再用数组下标取
    const latestR = await pool.query<{
      d: string; plat: string; down: string; top: string;
    }>(
      `select coalesce(doc->>'iDate','') d,
              coalesce(doc->>'pricePlatForm','') plat,
              coalesce(doc->>'downPrice','') down,
              coalesce(doc->>'topPrice','') top
         from records_data
        where tenant_id = $1 and kind = 'legacy.full.cjAlPrice'
          and coalesce(doc->>'topPrice','') <> '' and coalesce(doc->>'downPrice','') <> ''
        order by coalesce(doc->>'iDate','') desc, key desc
        limit 2`,
      [currentTenantId()],
    );

    const platforms = platR.rows.map((x) => ({
      platform: x.plat,
      count: Number(x.c),
      minDate: x.d_min,
      maxDate: x.d_max,
      missingCount: Number(x.missing),
      makerCount: Number(x.makers),
    }));
    const latestTwo = latestR.rows
      .filter((x) => x.d !== '')
      .map((x) => ({ date: x.d, platform: x.plat, downPrice: n(x.down), topPrice: n(x.top) }));
    const totalMissing = platforms.reduce((s2, x) => s2 + x.missingCount, 0);
    const makers = new Set(
      (await pool.query<{ m: string }>(
        `select distinct coalesce(doc->>'makePerson','') m from records_data
          where tenant_id = $1 and kind = 'legacy.full.cjAlPrice' and coalesce(doc->>'makePerson','') <> ''`,
        [currentTenantId()],
      )).rows.map((x) => x.m),
    ).size;

    return {
      items: r.items.map((p) => ({
        id: p._key,
        date: String(p.iDate ?? ''),
        topPrice: n(p.topPrice),
        downPrice: n(p.downPrice),
        spread: round2(n(p.topPrice) - n(p.downPrice)),
        platform: String(p.pricePlatForm ?? ''),
        madeBy: String(p.makePerson ?? ''),
      })),
      total: r.total, page, pageSize,
      summary: {
        // 老库 cjAlPrice 只有「日期 + 平台编号 + 高低价 + 维护人」五列：
        // 没有市场名称、没有版本号、没有下游引用张数。这三项在页面上如实写「来源缺失」。
        totalAll: platforms.reduce((s2, x) => s2 + x.count, 0),
        platforms,
        latestTwo,
        latestValid: latestTwo[0] ?? null,
        missingCount: totalMissing,
        makerCount: makers,
        hasVersionField: false,
        hasMarketNameField: false,
        hasDownstreamRefField: false,
      },
    };
  });

  // ── 9) 套保平仓（老库无持仓表，只有价格）────────────────────
  routes.set('GET page/hedgeClosing', async (input) => {
    const { query } = asPageInput(input);
    const days = Math.min(365, num(query?.days, 30));
    const r = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.cjAlPrice'
        order by doc->>'iDate' desc limit $2`, [currentTenantId(), days]);
    const prices = r.rows.map((x) => ({
      date: String(x.doc.iDate ?? ''),
      topPrice: n(x.doc.topPrice),
      downPrice: n(x.doc.downPrice),
    }));
    const store = storeOf();
    const closings = await store.list<Record<string, unknown>>(KIND_HEDGE_CLOSING, { limit: 500 });
    return {
      prices,
      latest: prices[0] ?? null,
      closings: closings.map((c) => ({ id: c.key, ...c.doc })),
      _noLegacyPosition: true,
      note: '老库 futureDetails=0 / futureReport=0，无期货持仓与套保台账；本页只提供铝价与自建平仓记录',
    };
  });

  routes.set('POST page/hedgeClosing/submit', async (input) => {
    const b = bodyOf(input);
    const priceDate = need(str(b.priceDate), 'priceDate');
    const price = n(b.price);
    const qtyTon = n(b.qtyTon);
    if (price <= 0) throw pageFail('INVALID_PRICE', 'price 必须 > 0', 400);
    if (qtyTon <= 0) throw pageFail('INVALID_QTY', 'qtyTon 必须 > 0', 400);
    // 价格日期必须真实存在于铝价表（防止平仓挂在不存在的行情上）
    const hit = await pool.query<{ c: string }>(
      `select count(*)::text c from records_data where tenant_id=$1 and kind='legacy.full.cjAlPrice' and doc->>'iDate'=$2`,
      [currentTenantId(), priceDate]);
    if (Number(hit.rows[0]?.c ?? 0) === 0) throw pageFail('PRICE_NOT_FOUND', `铝价表无 ${priceDate} 行情`, 404);
    const store = storeOf();
    const closingNo = str(b.closingNo) ?? `HC-${Date.now()}`;
    if (await store.has(KIND_HEDGE_CLOSING, closingNo)) {
      throw pageFail('ALREADY_EXISTS', `平仓单 ${closingNo} 已存在`, 409);
    }
    const doc = {
      closingNo, priceDate, price, qtyTon: round2(qtyTon),
      amount: round2(price * qtyTon),
      direction: str(b.direction) ?? 'sell',
      note: str(b.note) ?? '',
      at: new Date().toISOString(), by: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.cjAlPrice', key: priceDate },
    };
    await store.insert(KIND_HEDGE_CLOSING, closingNo, doc);
    return { ...doc, id: closingNo };
  });

  // ── 7) 财务审批流（T4）：hkhl 流水 → 审批视图 ─────────────────
  // 与 financeTaskRoute 的区别：那是任务处理（pending/processing/done/rejected），
  // 这是审批决定（pending/approved/rejected）。两者是不同业务动作，各记各的
  // kind（financeTaskStatus / financeWalkthroughDecision），不互相污染。
  // 诚实口径：老库 auditState 全 '00' 且无字典，审批状态是**新能力**，全记新 kind。
  const buildWalkthroughItem = (
    h: { _key: string; je?: string | number; detail?: string; jsr?: string; fsrq?: string },
    status: string,
  ) => ({
    id: h._key,
    // detail 实测 549/1601（34%）；空时给「（无摘要）」占位，不编造摘要内容
    title: String(h.detail ?? '') || '（无摘要）',
    amount: round2(n(h.je)),
    currency: 'CNY',
    status,
    submittedBy: String(h.jsr ?? ''),
    submittedAt: String(h.fsrq ?? ''),
  });

  routes.set('GET page/financeWalkthrough', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const r = await readLegacyPage<{
      _key: string; je?: string | number; detail?: string; jsr?: string; fsrq?: string;
    }>(pool, {
      table: 'hkhl',
      keyword: { fields: ['detail', 'jsr', 'khdm'], value: str(query?.keyword) },
      orderBy: { field: 'fsrq', dir: 'desc' },
      page, pageSize,
    });
    const store = storeOf();
    const decisions = await store.list<Record<string, unknown>>(KIND_FIN_WALKTHROUGH, { limit: 5000 });
    const decisionMap = new Map(decisions.map((x) => [x.key, x.doc]));
    const items = r.items.map((h) => {
      const st = decisionMap.get(h._key);
      return {
        ...buildWalkthroughItem(h, st ? String((st as { decision?: string }).decision ?? 'pending') : 'pending'),
        decidedAt: st ? String((st as { updatedAt?: string }).updatedAt ?? '') : null,
      };
    });
    // 汇总是**全量口径**（不随 keyword/page 收窄）：pending = 总数 − 已批 − 已驳
    const agg = await pool.query<{ total: string; decided: string; amount: string }>(
      `select
         (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.hkhl')::text as total,
         (select count(*) from records_data where tenant_id=$1 and kind='financeWalkthroughDecision'
            and doc->>'decision' in ('approved','rejected'))::text as decided,
         (select coalesce(sum(nullif(doc->>'je','')::numeric),0)
            from records_data where tenant_id=$1 and kind='legacy.full.hkhl')::text as amount`,
      [currentTenantId()],
    );
    const total = Number(agg.rows[0]?.total ?? 0);
    const decided = Number(agg.rows[0]?.decided ?? 0);
    return {
      items,
      total: r.total,
      page,
      pageSize,
      summary: {
        totalAmount: round2(Number(agg.rows[0]?.amount ?? 0)),
        pendingCount: total - decided,
        approvedCount: decisions.filter((x) => (x.doc as { decision?: string }).decision === 'approved').length,
        rejectedCount: decisions.filter((x) => (x.doc as { decision?: string }).decision === 'rejected').length,
      },
    };
  });

  routes.set('POST page/financeWalkthrough/{}/decision', async (input) => {
    const id = need(paramsOf(input)['0'], 'walkthroughId');
    const b = bodyOf(input);
    const decision = need(str(b.decision), 'decision');
    if (!['approved', 'rejected'].includes(decision)) {
      throw pageFail('INVALID_DECISION', `decision 只能是 approved/rejected：${decision}`, 400);
    }
    const hit = await pool.query<{ doc: Record<string, unknown> }>(
      `select doc from records_data where tenant_id=$1 and kind='legacy.full.hkhl' and key=$2`,
      [currentTenantId(), id]);
    const h = hit.rows[0]?.doc as { _key?: string; je?: string | number; detail?: string; jsr?: string; fsrq?: string } | undefined;
    if (!h) throw pageFail('NOT_FOUND', `资金流水 ${id} 不存在`, 404);
    const store = storeOf();
    if (await store.has(KIND_FIN_WALKTHROUGH, id)) {
      throw pageFail('ALREADY_DECIDED', `资金流水 ${id} 已有审批决定`, 409);
    }
    const doc = {
      itemId: id, decision, note: str(b.note) ?? '',
      updatedAt: new Date().toISOString(), updatedBy: currentTenantId(), version: '1',
      _legacyRef: { kind: 'legacy.full.hkhl', key: id },
    };
    await store.insert(KIND_FIN_WALKTHROUGH, id, doc);
    return { ...buildWalkthroughItem({ ...h, _key: id }, decision), decidedAt: doc.updatedAt };
  });

  return routes;
}
