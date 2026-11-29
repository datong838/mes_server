/**
 * invoice-match.page.ts —— M4-c 第二批（D 端）：发票核对（结算单 + 发票 + 提交核对）。
 *
 * 前端：D 端 `invoiceMatch`（`defaultInvoiceMatchApi` 直接 fetch，URL 带 period 查询）
 *   GET  /api/tnet/invoice-match/settlements?period=YYYY-MM → {items: SettlementLine[]}
 *   GET  /api/tnet/invoice-match/invoices?period=YYYY-MM    → {items: InvoiceLine[]}
 *   POST /api/tnet/invoice-match/match                      → {ok,code,message,results[]}
 *
 * 核对语义：逐对比较金额差；已标记 matched 的组合不重复匹配；
 * 同 period+pair 重复提交按 pair 去重（`pairKey = settlementId::invoiceId`，与前端一致）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_SETTLEMENT_LINE = 'settlementLine';
export const KIND_INVOICE_LINE = 'invoiceLine';
export const KIND_MATCH_RESULT = 'invoiceMatchResult';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const INVOICE_MATCH_PAGES: PageRouteDef[] = [
  { path: 'invoice-match/settlements', method: 'GET', kind: 'query' },
  { path: 'invoice-match/invoices', method: 'GET', kind: 'query' },
  { path: 'invoice-match/match', method: 'POST', kind: 'command' },
];

interface SettlementLine {
  settlementId: string;
  customerName: string;
  amount: number;
  currency: string;
  period: string;
}

interface InvoiceLine {
  invoiceId: string;
  invoiceNo: string;
  customerName: string;
  amount: number;
  currency: string;
  period: string;
  status: 'open' | 'matched' | 'voided';
}

interface MatchResult {
  settlementId: string;
  invoiceId: string;
  matched: boolean;
  diff: number;
}

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function createInvoiceMatchHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET invoice-match/settlements', async (input) => {
    const { query } = asPageInput(input);
    const period = str(query?.period);
    const res = await readList<SettlementLine>({
      pool, kind: KIND_SETTLEMENT_LINE,
      filters: [['period', period]],
      page: 1, pageSize: 500, withPaging: false,
    });
    return { items: res.items };
  });

  routes.set('GET invoice-match/invoices', async (input) => {
    const { query } = asPageInput(input);
    const period = str(query?.period);
    const res = await readList<InvoiceLine>({
      pool, kind: KIND_INVOICE_LINE,
      filters: [['period', period], ['status', str(query?.status)]],
      page: 1, pageSize: 500, withPaging: false,
    });
    return { items: res.items };
  });

  routes.set('POST invoice-match/match', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const period = str(b.period);
    if (!period || !PERIOD_RE.test(period)) throw pageFail('INVALID_PERIOD', 'period 必须是 YYYY-MM');
    const pairs = Array.isArray(b.pairs)
      ? b.pairs.filter((p): p is { settlementId: string; invoiceId: string } =>
        typeof p === 'object' && p !== null
        && typeof (p as Record<string, unknown>).settlementId === 'string'
        && typeof (p as Record<string, unknown>).invoiceId === 'string')
      : [];
    if (pairs.length === 0) throw pageFail('INVALID_PAIRS', 'pairs 不能为空');

    const s = storeOf(pool);
    const results: MatchResult[] = [];
    for (const pair of pairs) {
      const st = await s.get<SettlementLine>(KIND_SETTLEMENT_LINE, pair.settlementId);
      const inv = await s.get<InvoiceLine>(KIND_INVOICE_LINE, pair.invoiceId);
      if (st === undefined) throw pageFail('NOT_FOUND', `结算单不存在：${pair.settlementId}`, 404);
      if (inv === undefined) throw pageFail('NOT_FOUND', `发票不存在：${pair.invoiceId}`, 404);

      const diff = Math.round((st.doc.amount - inv.doc.amount) * 100) / 100;
      const matched = diff === 0 && inv.doc.status !== 'voided';
      results.push({ settlementId: pair.settlementId, invoiceId: pair.invoiceId, matched, diff });

      if (matched) {
        const key = `${st.doc.period}:${pair.settlementId}::${pair.invoiceId}`;
        await s.put(KIND_MATCH_RESULT, key, {
          settlementId: pair.settlementId, invoiceId: pair.invoiceId,
          period: st.doc.period, diff, matchedAt: new Date().toISOString(),
        });
        // 发票侧状态推进：已匹配（幂等：重复匹配同一对不重复写，只更新状态）
        if (inv.doc.status !== 'matched') {
          await s.put(KIND_INVOICE_LINE, pair.invoiceId, { ...inv.doc, status: 'matched' });
        }
      }
    }

    const ok = results.every((r) => r.matched);
    return {
      ok,
      code: ok ? 'OK' : 'DIFF_FOUND',
      message: ok ? '全部匹配成功' : `${results.filter((r) => !r.matched).length} 对存在差异`,
      results,
    };
  });

  return routes;
}
