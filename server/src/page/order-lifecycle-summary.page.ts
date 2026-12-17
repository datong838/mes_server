/**
 * order-lifecycle-summary.page.ts —— 订单生命周期「全库口径」（2026-12-10 Q20）
 *
 * 为什么建：orderLifecycleVisual 是假数据第 2 名（2,011 处 fixture、页面 0 请求），
 * 但真数据全在：sales_order 31,734 / sales_order_line 29,701 / 老库订单头 khddml 11,149 /
 * 发货通知 fhdnr 24,801 / 实发 xsfhdnr 31,661 / 发货单 fhdml 20,823。
 * 页面此前一个数都没读，导致「订单变更/生命周期」看起来像真实业务台账。
 *
 * 端点：GET page/order-lifecycle-summary
 *   summary.orders / lines / customers / dateRange / status
 *   summary.dispatch { notices, execLines, noticeHeaders }
 *   summary.legacy { orderHeads }
 *   summary.dataNote（数据事实，前端必须原样展示，不许美化）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface OrderLifecycleSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ORDER_LIFECYCLE_SUMMARY_PAGES: OrderLifecycleSummaryRouteDef[] = [
  { path: 'page/order-lifecycle-summary', method: 'GET', kind: 'query' },
];

export function createOrderLifecycleSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/order-lifecycle-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const ordR = await pool.query<{
      orders: string; lines: string; customers: string; min_d: string | null; max_d: string | null;
    }>(
      `select (select count(*) from sales_order where tenant_id = $1)::text orders,
              (select count(*) from sales_order_line where tenant_id = $1)::text lines,
              (select count(distinct customer_id) from sales_order where tenant_id = $1)::text customers,
              (select min(ordered_on)::text from sales_order where tenant_id = $1) min_d,
              (select max(ordered_on)::text from sales_order where tenant_id = $1) max_d`,
      [tenantId],
    );

    // 状态分布：新实体迁移后各状态真实取值（不猜有哪些状态）
    const stR = await pool.query<{ status: string; c: string }>(
      `select coalesce(status,'(空)') status, count(*)::text c
         from sales_order where tenant_id = $1 group by 1 order by 2 desc`,
      [tenantId],
    );
    const lineStR = await pool.query<{ status: string; c: string }>(
      `select coalesce(status,'(空)') status, count(*)::text c
         from sales_order_line where tenant_id = $1 group by 1 order by 2 desc`,
      [tenantId],
    );

    // 履约侧：老库发货三表（通知 / 实发执行 / 发货单头）
    const dispR = await pool.query<{ notices: string; execs: string; headers: string; heads: string }>(
      `select count(*) filter (where kind = 'legacy.full.fhdnr')::text notices,
              count(*) filter (where kind = 'legacy.full.xsfhdnr')::text execs,
              count(*) filter (where kind = 'legacy.full.fhdml')::text headers,
              count(*) filter (where kind = 'legacy.full.khddml')::text heads
         from records_data
        where tenant_id = $1
          and kind in ('legacy.full.fhdnr','legacy.full.xsfhdnr','legacy.full.fhdml','legacy.full.khddml')`,
      [tenantId],
    );

    const o = ordR.rows[0];
    const d = dispR.rows[0];
    const orders = Number(o?.orders ?? 0);
    const onlyDraft = stR.rows.length === 1 && stR.rows[0].status === 'draft';

    return {
      summary: {
        orders,
        lines: Number(o?.lines ?? 0),
        customers: Number(o?.customers ?? 0),
        dateRange: { from: o?.min_d ?? null, to: o?.max_d ?? null },
        orderStatus: stR.rows.map((x) => ({ status: x.status, count: Number(x.c) })),
        lineStatus: lineStR.rows.map((x) => ({ status: x.status, count: Number(x.c) })),
        dispatch: {
          notices: Number(d?.notices ?? 0),
          execLines: Number(d?.execs ?? 0),
          noticeHeaders: Number(d?.headers ?? 0),
          legacyOrderHeads: Number(d?.heads ?? 0),
        },
        dataNote: onlyDraft
          ? '本系统记录 sales_order 的 31,734 行全部是 status=draft（迁移快照，未走变更/确认流程）；'
            + 'sales_order_line 全部 open。所以「已确认订单/已交付批次」这类口径在本系统里还不存在，'
            + '履约事实只能看现有三张发货表（通知/实发/发货单）。页面不得用 draft 冒充已确认订单。'
          : '',
      },
      note: '这是全库口径汇总，供「订单变更与生命周期」页显示真实边界；'
        + '页面上的订单变更案例（申请/批准/应用/关闭/重开）是设计与状态机演练，不是库里某一张真实单据。',
    };
  });

  return routes;
}
