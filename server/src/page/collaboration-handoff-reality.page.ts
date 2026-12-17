/**
 * collaboration-handoff-reality.page.ts —— 跨岗协同交接的真单底（2026-12-11 Q73）
 *
 * 页面 /page/collaboration 原来有 5 条编造交接：CO-101 生产单 SC-2026-101 / CO-102 客户需求 XQ-2026-028 /
 * CO-103 收货批次 SH-2026-036 / CO-104 报价单 BJ-2026-052 / CO-105 销售订单 XS-2026-018（共 20 吨、已发 12 吨）。
 * 「查找工作区」页（TaskSearch）还按这 5 个假单号配了假交期（今日到期 / 3 天内 / 已逾期 / 本月内）。
 *
 * 真库实测（2026-12-11，mes_shard_01）：
 *   · 没有交接事项表（0 行）：交接状态只能写「待核对」，不能编「处理中」
 *   · production_order 39,035 张，全部 status=draft，due_at 全有值（max 2026-12-06 → 按今天都算逾期）
 *   · product_spec 10,473 条（active），可 join 到 944 个真物料
 *   · goods_receipt 4,610 张（status=draft）、goods_receipt_line 9,808 行
 *   · customer_quote 0 张 → 没有报价单可核（不能用价格表替代）
 *   · material_requisition 4,328 / purchase_order 4,070（本页只做计数底数）
 *
 * 端点：
 *   GET page/collaboration-handoff-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface CollaborationHandoffRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const COLLABORATION_HANDOFF_PAGES: CollaborationHandoffRouteDef[] = [
  { path: 'page/collaboration-handoff-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

export function createCollaborationHandoffHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/collaboration-handoff-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const summary = await pool.query(
      `select
         (select count(*)::int from production_order where tenant_id=$1) production_orders,
         (select count(*)::int from product_spec where tenant_id=$1) specs,
         (select count(*)::int from goods_receipt where tenant_id=$1) receipts,
         (select count(*)::int from goods_receipt_line where tenant_id=$1) receipt_lines,
         (select count(*)::int from customer_quote where tenant_id=$1) quotes,
         (select count(*)::int from material_requisition where tenant_id=$1) requisitions,
         (select count(*)::int from purchase_order where tenant_id=$1) purchase_orders`,
      [tenantId],
    );
    const c = summary.rows[0] ?? {};

    const prod = await pool.query(
      `select po.order_no, po.status, po.planned_qty::text qty, po.due_at,
              i.code item_code, coalesce(nullif(i.name,''), i.code) item_name
         from production_order po
         join item i on i.id = po.item_id
        where po.tenant_id=$1
          and po.order_no not like 'LEGACY%'
          and i.code not like 'LEGACY%'
        order by po.order_no desc
        limit 1`,
      [tenantId],
    );
    const p = prod.rows[0] ?? null;

    const spec = await pool.query(
      `select ps.code, ps.status, i.code item_code, coalesce(nullif(i.name,''), i.code) item_name
         from product_spec ps
         join item i on i.id = ps.item_id
        where ps.tenant_id=$1
          and ps.code not like '%#%'
          and i.code not like 'LEGACY%'
          and i.code ~ '^XD'
          and coalesce(i.name,'') <> ''
          and i.name <> i.code
        order by ps.code desc
        limit 1`,
      [tenantId],
    );
    const sp = spec.rows[0] ?? null;

    const receipt = await pool.query(
      `select r.receipt_no, r.received_at, r.status,
              (select count(*)::int from goods_receipt_line l where l.receipt_id = r.id) lines
         from goods_receipt r
        where r.tenant_id=$1 and r.receipt_no not like 'LEGACY%'
        order by r.receipt_no desc
        limit 1`,
      [tenantId],
    );
    const rc = receipt.rows[0] ?? null;

    return {
      summary: {
        productionOrders: num(c.production_orders),
        specs: num(c.specs),
        receipts: num(c.receipts),
        receiptLines: num(c.receipt_lines),
        quotes: num(c.quotes),
        requisitions: num(c.requisitions),
        purchaseOrders: num(c.purchase_orders),
      },
      production: p
        ? {
            orderNo: String(p.order_no),
            status: String(p.status ?? ''),
            plannedQty: String(p.qty ?? '0'),
            dueAt: p.due_at ? new Date(p.due_at).toISOString() : '',
            itemCode: String(p.item_code ?? ''),
            itemName: String(p.item_name ?? ''),
          }
        : null,
      spec: sp
        ? { code: String(sp.code), status: String(sp.status ?? ''), itemCode: String(sp.item_code ?? ''), itemName: String(sp.item_name ?? '') }
        : null,
      receipt: rc
        ? {
            receiptNo: String(rc.receipt_no),
            receivedAt: rc.received_at ? new Date(rc.received_at).toISOString().slice(0, 10) : '',
            status: String(rc.status ?? ''),
            lines: num(rc.lines),
          }
        : null,
      quote: null,
      note: '现有数据没有交接事项表（0 行）：五条交接按各自业务域的最近一张真单取数，状态只写单据字段原值，不编「处理中/待核对」这类进度。',
    };
  });

  return routes;
}
