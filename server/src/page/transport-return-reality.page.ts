/**
 * transport-return-reality.page.ts —— 运输/签收/退回/费用与回款的真数底（2026-12-11 Q75 后半）
 *
 * 页面 /page/transport-delivery 原来整套是合成会话：
 *   装载 100 / 卸货 90 / 合格 60 / 破损 0 / 拒收 30 / 短少 10（transportModel 初始表单）；
 *   退回许可 RETURN-AUTH-2026-01、拒收原件 R001—R020 返 20 件 + R021—R030 返 10 件、已接受 A001—A010 退 10 件；
 *   运费 150 减折扣 50、payee CARRIER-PAYEE-2026-01、法人 LEGAL-CG-2026-021、单位 DRILL-UOM-PIECE（financeReturnModel）。
 *
 * 真库实测（2026-12-11，mes_shard_01）：
 *   · sales_return 1 行，但 return_no = 'LEGACY_DEFAULT_sales_return'（迁移锚点）→ 真退货单 0 张；sales_return_line 0 行
 *   · return_authorization / _line / _evidence / _fulfillment / _disposition_* 全 0 → 一次退回许可与履行都没有
 *   · transport_freight_expense_application 0、expense_document 0、expense_lifecycle_* 0 → 没有核费与费用单
 *   · transport_delivery 0、payment 0、receivable_interest_* 0 → 回款一侧也没有记录
 *   · 真实可查的只有 delivery 21,063 张 / delivery_line 55,007 行（发货本身）
 *
 * 端点：
 *   GET page/transport-return-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface TransportReturnRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const TRANSPORT_RETURN_PAGES: TransportReturnRouteDef[] = [
  { path: 'page/transport-return-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createTransportReturnHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/transport-return-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from delivery where tenant_id=$1) deliveries,
         (select count(*)::int from delivery_line where tenant_id=$1) delivery_lines,
         (select count(*)::int from transport_delivery where tenant_id=$1) transports,
         (select count(*)::int from sales_return where tenant_id=$1 and return_no not like 'LEGACY%') returns_real,
         (select count(*)::int from sales_return where tenant_id=$1) returns_total,
         (select count(*)::int from sales_return_line where tenant_id=$1) return_lines,
         (select count(*)::int from return_authorization where tenant_id=$1) return_auths,
         (select count(*)::int from return_fulfillment where tenant_id=$1) return_fulfillments,
         (select count(*)::int from return_disposition_application where tenant_id=$1) return_dispositions,
         (select count(*)::int from transport_freight_expense_application where tenant_id=$1) freight_apps,
         (select count(*)::int from expense_document where tenant_id=$1) expense_docs,
         (select count(*)::int from payment where tenant_id=$1) payments`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const summary = {
      deliveries: num(c.deliveries),
      deliveryLines: num(c.delivery_lines),
      transports: num(c.transports),
      returnsReal: num(c.returns_real),
      returnsTotal: num(c.returns_total),
      returnLines: num(c.return_lines),
      returnAuths: num(c.return_auths),
      returnFulfillments: num(c.return_fulfillments),
      returnDispositions: num(c.return_dispositions),
      freightApps: num(c.freight_apps),
      expenseDocs: num(c.expense_docs),
      payments: num(c.payments),
    };

    const available =
      summary.returnAuths > 0 || summary.returnsReal > 0 || summary.transports > 0 || summary.freightApps > 0;

    const reason = available
      ? '现有数据已有退回许可/退货单/运输记录，可按实际单据办理。'
      : `现有数据没有退回许可与退货单：return_authorization ${summary.returnAuths} 条、`
        + `真退货单 ${summary.returnsReal} 张（sales_return 仅 ${summary.returnsTotal} 条 LEGACY 锚点）、退货行 ${summary.returnLines} 行、`
        + `退回履行 ${summary.returnFulfillments} 条、退回处置 ${summary.returnDispositions} 条；`
        + `运输记录 ${summary.transports} 条、运费核费 ${summary.freightApps} 条、费用单 ${summary.expenseDocs} 张、收款 ${summary.payments} 条。`
        + `真实可查的只有发货单 ${summary.deliveries.toLocaleString('zh-CN')} 张（明细 ${summary.deliveryLines.toLocaleString('zh-CN')} 行）。`
        + '因此本轮「退回许可 → 实际返仓 → 处置」与「核费 → 费用单 → 采用/反向」都没有前置原件，不能办理。';

    return {
      summary,
      available,
      reason,
      sourceTables: [
        { table: 'delivery', rows: summary.deliveries },
        { table: 'transport_delivery', rows: summary.transports },
        { table: 'return_authorization', rows: summary.returnAuths },
        { table: 'sales_return（排除 LEGACY 锚点）', rows: summary.returnsReal },
        { table: 'sales_return_line', rows: summary.returnLines },
        { table: 'return_fulfillment', rows: summary.returnFulfillments },
        { table: 'return_disposition_application', rows: summary.returnDispositions },
        { table: 'transport_freight_expense_application', rows: summary.freightApps },
        { table: 'expense_document', rows: summary.expenseDocs },
        { table: 'payment', rows: summary.payments },
      ],
    };
  });

  return routes;
}
