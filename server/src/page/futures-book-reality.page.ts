/**
 * futures-book-reality.page.ts —— 期货交易台账的真数底（2026-12-11 Q84）
 *
 * 页面 /page/futures-book（futuresBookVisual/FuturesBook.tsx）原来把整套期货流水写死在组件里：
 *   BASE 3 条（10-09 开 10 手 @21240、10-15 平 10 @21180、10-28 底仓 22 @21780）
 *   TRADES 7 条（11-13 至 11-20，AL2612 开/平 2/2/2/6/4/2 手、AL2701 开 11 手，价格 21840~21980，手续费 30/60/90/165）
 *   结算价恒取 21860 / 21930 / 21900，保证金按 8% 估，还写了「10 月开 32 − 平 10 = 22」「11-20 收盘 AL2612 32 + AL2701 11」
 *   这类跨月结转故事。
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   · commodity_trade 只有 1 行，且是 LEGACY_DEFAULT_commodity_trade（lots=0、trade_price=0、status=draft）
 *     → 有效成交 0 笔
 *   · trade_settlement 0 行、settlement_allocation 0 行
 *     → 没有结算价、没有保证金分摊
 *   结论：期货账本没有任何可接的真成交与结算，页面应走空态，不能展示本地流水。
 *
 * 端点：
 *   GET page/futures-book-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface FuturesBookRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const FUTURES_BOOK_REALITY_PAGES: FuturesBookRealityRouteDef[] = [
  { path: 'page/futures-book-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createFuturesBookRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/futures-book-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from commodity_trade where tenant_id=$1) trades,
         (select count(*)::int from commodity_trade
           where tenant_id=$1 and trade_no <> 'LEGACY_DEFAULT_commodity_trade'
             and lots > 0 and trade_price > 0) valid_trades,
         (select count(*)::int from trade_settlement where tenant_id=$1) settlements,
         (select count(*)::int from settlement_allocation where tenant_id=$1) allocations`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const rows = await pool.query(
      `select trade_no, contract_no, trade_date::text trade_date, direction, operation_kind,
              lots::text lots, quantity_per_lot::text quantity_per_lot, trade_price::text trade_price,
              fee_amount::text fee_amount, status
         from commodity_trade
        where tenant_id=$1 and trade_no <> 'LEGACY_DEFAULT_commodity_trade'
          and lots > 0 and trade_price > 0
        order by trade_date desc, trade_no desc
        limit 200`,
      [tenantId],
    );

    const validTrades = num(c.valid_trades);
    const settlements = num(c.settlements);

    return {
      summary: {
        trades: num(c.trades),
        validTrades,
        settlements,
        allocations: num(c.allocations),
      },
      trades: rows.rows.map((r: Record<string, unknown>) => ({
        tradeNo: String(r.trade_no ?? ''),
        contract: String(r.contract_no ?? ''),
        tradeDate: String(r.trade_date ?? ''),
        direction: String(r.direction ?? ''),
        operationKind: String(r.operation_kind ?? ''),
        lots: num(r.lots),
        quantityPerLot: String(r.quantity_per_lot ?? '0'),
        tradePrice: String(r.trade_price ?? '0'),
        feeAmount: String(r.fee_amount ?? '0'),
        status: String(r.status ?? ''),
      })),
      available: validTrades > 0,
      reason: validTrades > 0
        ? '现有数据存在有效期货成交，可按实际成交办理。'
        : `现有数据没有有效期货成交：commodity_trade 共 ${num(c.trades)} 行，其中只有 LEGACY_DEFAULT 占位（0 手 0 价 draft），有效成交 0 笔；`
          + `trade_settlement ${settlements} 行、settlement_allocation ${num(c.allocations)} 行 —— 没有结算价，也没有保证金分摊。`,
      note: '期货账本需要逐笔成交、原腿指向与结算价三样原件；现有数据这三样都没有，因此本页不展示任何本地流水，也不按写死结算价估算浮动盈亏。',
    };
  });

  return routes;
}
