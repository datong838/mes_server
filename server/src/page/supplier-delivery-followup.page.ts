/**
 * supplier-delivery-followup.page.ts —— 采购单到货进度（新表 purchase_order / purchase_order_line / goods_receipt_line）
 * 2026-12-10 Q68 · p045
 *
 * 为什么建：供应商交期跟进页原来是 2 条编造批次（第一批 300 千克已到 / 第二批 200 千克待到，
 * 采购单 CG-2026-027 / 华源材料 / 6063 铝棒 500 千克）。
 * 实测真数据齐全：
 *   purchase_order 4,070 / purchase_order_line 9,209
 *   goods_receipt 4,610 / goods_receipt_line 9,808（其中 8,639 行带 purchase_order_line_id，9,803 行 received_qty > 0）
 * 所以「订购量 vs 已收量 vs 要求到货日」可以逐行算，不需要编。
 *
 * 端点：
 *   GET page/supplier-delivery-followup            按采购单聚合的到货进度列表（可选 keyword / status）
 *   GET page/supplier-delivery-followup?orderNo=X  该单逐行订购量 vs 已收量
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface SupplierDeliveryFollowupRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SUPPLIER_DELIVERY_FOLLOWUP_PAGES: SupplierDeliveryFollowupRouteDef[] = [
  { path: 'page/supplier-delivery-followup', method: 'GET', kind: 'query' },
];

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * 采购单的真实供应商名：purchase_order.supplier_id 实测 4,070/4,070 全指向迁移锚点
 * LEGACY_DEFAULT_business_partner，取不到真名。
 * 但老库收货行 clrkdnr 带 cgdh（形如 `<2025040035#4=1>`），收货头 clrkdml 带 gysdm，
 * gysdm 能对上 business_partner.code（187 家供应商）。实测 3,539 张采购单可匹配。
 * 只对当前页的 20~200 张单批量查一次，避免全表 4,070×9,808 的笛卡尔扫。
 */
async function supplierNamesByOrder(pool: Pool, tenantId: string, orderNos: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (orderNos.length === 0) return out;
  const r = await pool.query<{ order_no: string; name: string }>(
    `select distinct on (split_part(replace(coalesce(r.doc->>'cgdh',''),'<',''),'#',1))
            split_part(replace(coalesce(r.doc->>'cgdh',''),'<',''),'#',1) order_no,
            case when coalesce(bp.code,'') like 'LEGACY%' then '' else coalesce(bp.name,'') end name
       from records_data r
       join records_data h on h.tenant_id = r.tenant_id
                          and h.kind = 'legacy.full.clrkdml'
                          and h.doc->>'rkdh' = r.doc->>'rkdh'
       join business_partner bp on bp.tenant_id = r.tenant_id
                               and bp.code = btrim(coalesce(h.doc->>'gysdm',''))
      where r.tenant_id = $1
        and r.kind = 'legacy.full.clrkdnr'
        and split_part(replace(coalesce(r.doc->>'cgdh',''),'<',''),'#',1) = any($2::text[])
        and coalesce(bp.name,'') <> ''
      order by 1, 2 desc`,
    [tenantId, orderNos],
  );
  for (const x of r.rows) if (x.name) out.set(x.order_no, x.name);
  return out;
}



export function createSupplierDeliveryFollowupHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/supplier-delivery-followup', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const orderNo = (str(query?.orderNo) ?? '').trim();

    // ── 单张采购单的逐行进度
    if (orderNo) {
      const head = await pool.query<{ order_no: string; ordered_on: string; status: string; partner: string }>(
        `select po.order_no,
                to_char(po.ordered_on,'YYYY-MM-DD') ordered_on,
                coalesce(po.status,'') status,
                case when coalesce(bp.code,'') like 'LEGACY%' then '' else coalesce(bp.name,'') end partner
           from purchase_order po
           left join business_partner bp on bp.id = po.supplier_id and bp.tenant_id = po.tenant_id
          where po.tenant_id = $1 and po.order_no = $2
          limit 1`,
        [tenantId, orderNo],
      );
      if (head.rows.length === 0) {
        return {orderNo, head: null, lines: [], note: '没有这张采购单。'};
      }
      const lines = await pool.query<{
        line_no: string; item_code: string; item_name: string; qty: string; received: string; uom: string; due_on: string; price_state: string;
      }>(
        `select pol.line_no::text line_no,
                coalesce(i.code,'') item_code,
                coalesce(i.name,'') item_name,
                coalesce(pol.quantity,0)::text qty,
                coalesce((select sum(grl.received_qty) from goods_receipt_line grl
                           where grl.tenant_id = pol.tenant_id and grl.purchase_order_line_id = pol.id),0)::text received,
                coalesce(u.code,'') uom,
                coalesce(to_char(pol.due_on,'YYYY-MM-DD'),'') due_on,
                coalesce(pol.price_state,'') price_state
           from purchase_order_line pol
           left join item i on i.id = pol.item_id and i.tenant_id = pol.tenant_id
           left join uom u on u.id = pol.uom_id and u.tenant_id = pol.tenant_id
          where pol.tenant_id = $1
            and pol.purchase_order_id = (select id from purchase_order where tenant_id = $1 and order_no = $2 limit 1)
          order by pol.line_no`,
        [tenantId, orderNo],
      );
      const nameMap = await supplierNamesByOrder(pool, tenantId, [orderNo]);
      return {
        orderNo,
        head: {
          orderNo: head.rows[0].order_no,
          orderedOn: head.rows[0].ordered_on,
          status: head.rows[0].status,
          supplierName: nameMap.get(orderNo) ?? '',
          supplierFromReceipts: nameMap.has(orderNo),
        },
        lines: lines.rows.map((x) => ({
          lineNo: Number(x.line_no),
          itemCode: x.item_code,
          itemName: x.item_name,
          quantity: Number(x.qty),
          receivedQty: round3(Number(x.received)),
          uom: x.uom,
          dueOn: x.due_on,
          priceState: x.price_state,
        })),
        note: '已收量 = goods_receipt_line.received_qty 按 purchase_order_line_id 汇总；未收货行为 0。',
      };
    }

    // ── 列表：按采购单聚合
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = (str(query?.keyword) ?? '').trim();
    const onlyPending = (str(query?.status) ?? '') === 'pending';

    const args: unknown[] = [tenantId];
    let kwSql = '';
    if (keyword) {
      args.push(`%${keyword}%`);
      kwSql = ` and (po.order_no ilike $${args.length} or bp.name ilike $${args.length})`;
    }
    const havingSql = onlyPending ? ' having coalesce(sum(pol.quantity),0) > coalesce(sum(rx.received),0)' : '';

    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from (
         select po.id
           from purchase_order po
           left join business_partner bp on bp.id = po.supplier_id and bp.tenant_id = po.tenant_id
           join purchase_order_line pol on pol.purchase_order_id = po.id and pol.tenant_id = po.tenant_id
           left join lateral (
             select sum(grl.received_qty) received from goods_receipt_line grl
              where grl.tenant_id = pol.tenant_id and grl.purchase_order_line_id = pol.id
           ) rx on true
          where po.tenant_id = $1 ${kwSql}
          group by po.id ${havingSql}
       ) t`,
      args,
    );

    const listArgs = [...args, pageSize, (page - 1) * pageSize];
    const rows = await pool.query<{
      order_no: string; ordered_on: string; status: string; partner: string;
      lines: string; qty: string; received: string; earliest_due: string; overdue_lines: string;
    }>(
      `select po.order_no,
              coalesce(to_char(min(po.ordered_on),'YYYY-MM-DD'),'') ordered_on,
              coalesce(po.status,'') status,
              case when coalesce(bp.code,'') like 'LEGACY%' then '' else coalesce(bp.name,'') end partner,
              count(pol.id)::text lines,
              coalesce(sum(pol.quantity),0)::text qty,
              coalesce(sum(rx.received),0)::text received,
              coalesce(to_char(min(pol.due_on),'YYYY-MM-DD'),'') earliest_due,
              count(*) filter (where pol.due_on < current_date and coalesce(rx.received,0) < pol.quantity)::text overdue_lines
         from purchase_order po
         left join business_partner bp on bp.id = po.supplier_id and bp.tenant_id = po.tenant_id
         join purchase_order_line pol on pol.purchase_order_id = po.id and pol.tenant_id = po.tenant_id
         left join lateral (
           select sum(grl.received_qty) received from goods_receipt_line grl
            where grl.tenant_id = pol.tenant_id and grl.purchase_order_line_id = pol.id
         ) rx on true
        where po.tenant_id = $1 ${kwSql}
        group by po.id, po.order_no, po.status, bp.name, bp.code ${havingSql}
        order by po.order_no desc
        limit $${listArgs.length - 1} offset $${listArgs.length}`,
      listArgs,
    );

    const orderNos = rows.rows.map((x) => x.order_no);
    const nameMap = await supplierNamesByOrder(pool, tenantId, orderNos);
    return {
      items: rows.rows.map((x) => {
        const qty = round3(Number(x.qty));
        const received = round3(Number(x.received));
        return {
          orderNo: x.order_no,
          orderedOn: x.ordered_on,
          status: x.status,
          supplierName: nameMap.get(x.order_no) ?? '',
          lineCount: Number(x.lines),
          orderedQty: qty,
          receivedQty: received,
          openQty: round3(Math.max(0, qty - received)),
          earliestDue: x.earliest_due,
          overdueLines: Number(x.overdue_lines),
        };
      }),
      total: num(cnt.rows[0]?.c, 0),
      page,
      pageSize,
      note: '按采购单聚合：订购量 = purchase_order_line.quantity 合计，已收量 = goods_receipt_line.received_qty 合计；'
        + '逾期行 = 要求到货日早于今天且未收满的行数。供应商名取 business_partner.name，没有则为空（不拿编码充名字）。',
    };
  });

  return routes;
}
