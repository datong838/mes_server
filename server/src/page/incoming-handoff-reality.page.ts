/**
 * incoming-handoff-reality.page.ts —— 来料跨岗交接页的真数底（2026-12-10 Q68）
 *
 * 页面 /page/incoming-handoff-route 原来写死三段单据：采购单 CG-2026-018（铝棒 8,000 千克）、
 * 收货单 SH-2026-016（铝棒 1,000 千克）、检验批次 JY-2026-036（6063 铝棒）。
 *
 * 实测（2026-12-10）：真单据在库里，只是编号不是那套编的
 *   · purchase_order 4,070 张（端点口径 4,069 张非锚点）→ 取最近一张
 *   · goods_receipt / clrkdml 4,610 张 → 取最近一张
 *   · quality_observation 0 / quality_sampling_collection 0 → 检验这一段没有记录
 *
 * 端点：GET page/incoming-handoff-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface IncomingHandoffRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const INCOMING_HANDOFF_PAGES: IncomingHandoffRouteDef[] = [
  { path: 'page/incoming-handoff-reality', method: 'GET', kind: 'query' },
];

export function createIncomingHandoffHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/incoming-handoff-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from purchase_order where tenant_id=$1) purchase_orders,
         (select count(*)::int from records_data where tenant_id=$1 and kind='legacy.full.clrkdml') inbound_orders,
         (select count(*)::int from quality_observation where tenant_id=$1) observations,
         (select count(*)::int from quality_sampling_collection where tenant_id=$1) collections`,
      [tenantId],
    );

    const po = await pool.query(
      `select order_no, to_char(created_at,'YYYY-MM-DD') created_on, status
         from purchase_order
        where tenant_id=$1 and order_no not like 'LEGACY%'
        order by order_no desc limit 1`,
      [tenantId],
    );
    const gr = await pool.query(
      `select doc->>'rkdh' rkdh,
              coalesce(doc->>'gysdm','') gysdm,
              coalesce(doc->>'rksj','') rksj,
              coalesce(nullif(doc->>'je','')::numeric,0)::text je
         from records_data
        where tenant_id=$1 and kind='legacy.full.clrkdml'
        order by doc->>'rkdh' desc limit 1`,
      [tenantId],
    );

    const c = counts.rows[0] ?? {};
    return {
      summary: {
        purchaseOrders: num(c.purchase_orders, 0),
        inboundOrders: num(c.inbound_orders, 0),
        observations: num(c.observations, 0),
        collections: num(c.collections, 0),
      },
      latestPurchase: po.rows[0]
        ? { orderNo: po.rows[0].order_no, createdOn: po.rows[0].created_on, status: po.rows[0].status }
        : null,
      latestInbound: gr.rows[0]
        ? {
            inboundNo: gr.rows[0].rkdh,
            supplierCode: gr.rows[0].gysdm,
            receivedOn: String(gr.rows[0].rksj).slice(0, 10),
            amount: String(gr.rows[0].je),
          }
        : null,
    };
  });

  return routes;
}
