/**
 * shipping-notice-reality.page.ts —— 发货通知与出库的真数底（2026-12-11 Q74）
 *
 * 页面 /page/shipping（shippingVisual）原来整套是合成会话：初始表单写死
 * 通知量 100 kg / 交期 2026-10-30 / 库存实物 100 / 原预约 100 / 实际出库 60 / 关闭 40 / 移量 20，
 * 客户写「华源制造」、订单写 XS-2026-020、合同写 100 kg，连 100 kg 上限都是写死的。
 *
 * 真库实测（2026-12-11，mes_shard_01）：
 *   · delivery_notice / _line / _line_closure / _carryover / _change / _fulfillment 全 0 行
 *     → 一张发货通知都没编制过，也没有批准、关闭与承接
 *   · delivery 21,063 张、delivery_line 55,007 行 → 真实发货单是有的（status=draft，有 shipped_at 与客户）
 *   · inventory_balance 1 行且 quantity=0、预约（material_lot 上的 hold / reservation 相关表）0 行
 *     → 库存实物与预约都不可用，任何正数出库都必须被拒
 *
 * 端点：
 *   GET page/shipping-notice-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ShippingNoticeRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SHIPPING_NOTICE_REALITY_PAGES: ShippingNoticeRouteDef[] = [
  { path: 'page/shipping-notice-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createShippingNoticeRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/shipping-notice-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from delivery where tenant_id=$1) deliveries,
         (select count(*)::int from delivery_line where tenant_id=$1) delivery_lines,
         (select count(*)::int from delivery_notice where tenant_id=$1) notices,
         (select count(*)::int from delivery_notice_line where tenant_id=$1) notice_lines,
         (select count(*)::int from delivery_notice_line_closure where tenant_id=$1) closures,
         (select count(*)::int from delivery_notice_carryover where tenant_id=$1) carryovers,
         (select count(*)::int from delivery_notice_change where tenant_id=$1) changes,
         (select count(*)::int from inventory_balance where tenant_id=$1) balances,
         (select coalesce(sum(quantity),0)::text from inventory_balance where tenant_id=$1) balance_qty`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const latest = await pool.query(
      `select d.delivery_no, d.shipped_at, d.status, bp.name customer_name,
              (select count(*)::int from delivery_line l where l.delivery_id = d.id) lines,
              (select coalesce(sum(l.quantity),0)::text from delivery_line l where l.delivery_id = d.id) qty,
              (select coalesce(sum(l.weight_kg),0)::text from delivery_line l where l.delivery_id = d.id) weight_kg
         from delivery d
         left join business_partner bp on bp.id = d.customer_id
        where d.tenant_id=$1
        order by d.delivery_no desc
        limit 1`,
      [tenantId],
    );
    const d = latest.rows[0] ?? null;

    return {
      summary: {
        deliveries: num(c.deliveries),
        deliveryLines: num(c.delivery_lines),
        notices: num(c.notices),
        noticeLines: num(c.notice_lines),
        closures: num(c.closures),
        carryovers: num(c.carryovers),
        changes: num(c.changes),
        balances: num(c.balances),
        balanceQty: String(c.balance_qty ?? '0'),
      },
      // 发货通知链一张都没有 → 编制/批准/关闭/承接都没有前置原件。
      noticeAvailable: num(c.notices) > 0,
      latestDelivery: d
        ? {
            deliveryNo: String(d.delivery_no),
            customerName: String(d.customer_name ?? '客户未标'),
            shippedAt: d.shipped_at ? new Date(d.shipped_at).toISOString().slice(0, 10) : '',
            status: String(d.status ?? ''),
            lines: num(d.lines),
            qty: String(d.qty ?? '0'),
            weightKg: String(d.weight_kg ?? '0'),
          }
        : null,
      reason: num(c.notices) > 0
        ? '现有数据已存在发货通知，可按实际通知办理。'
        : `现有数据没有发货通知（delivery_notice 0 张、通知行 0 行、关闭 0 条、承接 0 条）：编制/批准/关闭/承接都没有前置原件。`
          + `真实发货单 ${num(c.deliveries).toLocaleString('zh-CN')} 张（明细 ${num(c.delivery_lines).toLocaleString('zh-CN')} 行）可以查看，`
          + `但库存实物 ${String(c.balance_qty ?? '0')} kg、预约 0 → 任何正数出库都必须被拒。`,
    };
  });

  return routes;
}
