/**
 * purchase-orders.page.ts —— 采购单列表 + 详情（2026-12-08，对应数据契约卡 01）
 *
 * 设计依据（全部为聚合实测，见 tasknet/数据契约卡/01-采购单.md）：
 *   · 单头：`purchase_order` 4,070 行（其中 1 行 LEGACY_DEFAULT 锚点）
 *   · 行：`purchase_order_line` 9,209 行
 *   · 价格：`purchase_commercial_revision` confirmed 5,244 行（真实单价 + 税率 0.13）
 *           —— 行表 `unit_price` 全 null，价格在 companion 表（纪律 3）
 *   · 供应商：源系统采购单**没有供应商字段**。真实路径是复合键派生（纪律 2）：
 *       `cljhcgdml.cgdh` ← `clrkdnr.cgdh`（复合 `<单号#数量=件数>`）→ `rkdh`
 *                        → `clrkdml.gysdm` → `business_partner.name`
 *       覆盖 3,539/4,069 = 87.0%，其余标「无收货记录」。
 *   · 金额：`unit_price × quantity`，**`priceType` 决定尺度**（契约卡 D-15）：
 *       priceType='1' 直乘（603 单精确匹配）；priceType='3' 需 ÷1000（37 单验证）。
 *       priceType 在 legacy `cljhcgdnr` 上，本端点按单号取众数值，非 1/3 时按 1 处理并标记。
 *
 * 端点：
 *   GET page/purchase-orders?page&pageSize&keyword  列表
 *   GET page/purchase-orders/{orderNo}              详情（含行明细）
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface PurchaseOrdersRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PURCHASE_ORDERS_PAGES: PurchaseOrdersRouteDef[] = [
  { path: 'page/purchase-orders', method: 'GET', kind: 'query' },
  { path: 'page/purchase-orders/{}', method: 'GET', kind: 'query' },
];

const TENANT_PLACEHOLDER = '$1';

/** 供应商派生 CTE：复合键解析 → 收货单 → 供方代码 → 名称。全为聚合口径。 */
const SUPPLIER_CTE = `
  sup as (
    select p.po, min(b.name) nm
      from (select substring(doc->>'cgdh' from '^<([0-9]+)#') po,
                   doc->>'rkdh' rkdh
              from records_data
             where tenant_id = ${TENANT_PLACEHOLDER}::uuid
               and kind = 'legacy.full.clrkdnr'
               and doc->>'cgdh' like '<%') p
      join records_data h
        on h.tenant_id = ${TENANT_PLACEHOLDER}::uuid
       and h.kind = 'legacy.full.clrkdml'
       and h.doc->>'rkdh' = p.rkdh
      join business_partner b on b.code = h.doc->>'gysdm'
     where p.po is not null
     group by 1
  )`;

/** priceType 众数 CTE：判断该单金额是否需要 ÷1000。 */
const PRICE_TYPE_CTE = `
  pt as (
    select doc->>'cgdh' po,
           mode() within group (order by coalesce(doc->>'priceType', '1')) pt
      from records_data
     where tenant_id = ${TENANT_PLACEHOLDER}::uuid
       and kind = 'legacy.full.cljhcgdnr'
     group by 1
  )`;

function paramsOf(input: unknown): Record<string, string> {
  return (input as { params?: Record<string, string> })?.params ?? {};
}

/** 金额尺度：priceType=3 时源单价放大 1000 倍（实测 37 单），需还原。 */
function scaleFor(pt: string | null | undefined): number {
  return pt === '3' ? 1000 : 1;
}

export function createPurchaseOrdersHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/purchase-orders', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const tenantId = currentTenantId();
    const offset = (page - 1) * pageSize;

    const filter = kw ? `and (o.order_no ilike $2 or sup.nm ilike $2)` : '';
    const listParams: unknown[] = kw
      ? [tenantId, `%${kw}%`, pageSize, offset]
      : [tenantId, pageSize, offset];
    const limIdx = kw ? '$3' : '$2';
    const offIdx = kw ? '$4' : '$3';

    const sql = `
      with ${SUPPLIER_CTE}, ${PRICE_TYPE_CTE}
      select o.order_no,
             o.ordered_on::text as ordered_on,
             o.status,
             o.currency_code,
             coalesce(sup.nm, '') as supplier,
             coalesce(pt.pt, '1') as price_type,
             count(l.id)::int as line_count,
             coalesce(sum(
               case when rev.unit_price is null then 0
                    else rev.unit_price * l.quantity
               end), 0)::text as amount,
             count(rev.unit_price)::int as priced_lines,
             sum(case when rev.unit_price is null then 1 else 0 end)::int as pending_lines
        from purchase_order o
        left join purchase_order_line l on l.purchase_order_id = o.id
        left join purchase_commercial_revision rev
               on rev.purchase_order_line_id = l.id and rev.price_state = 'confirmed'
        left join sup on sup.po = o.order_no
        left join pt on pt.po = o.order_no
       where o.order_no not like 'LEGACY_DEFAULT%' ${filter}
       group by o.order_no, o.ordered_on, o.status, o.currency_code, sup.nm, pt.pt
       order by o.ordered_on desc nulls last, o.order_no desc
       limit ${limIdx} offset ${offIdx}`;

    // 金额尺度在 JS 侧按每单 price_type 还原（priceType=3 → ÷1000）
    const raw = await pool.query(sql, listParams);

    const items = raw.rows.map((r: {
      order_no: string; ordered_on: string | null; status: string; currency_code: string;
      supplier: string; price_type: string; line_count: number; amount: string;
      priced_lines: number; pending_lines: number;
    }) => {
      const k = scaleFor(r.price_type);
      const amount = k === 1 ? Number(r.amount) : Number(r.amount) / k;
      return {
        orderNo: r.order_no,
        orderedOn: r.ordered_on,
        status: r.status,
        currency: r.currency_code,
        supplier: r.supplier || null,
        supplierNote: r.supplier ? null : '无收货记录，供应商不可得',
        lineCount: r.line_count,
        amount: Math.round(amount * 100) / 100,
        pricedLines: r.priced_lines,
        pendingLines: r.pending_lines,
        amountNote: r.pending_lines > 0 ? `${r.pending_lines} 行待定价，金额仅含有价行` : null,
      };
    });

    const cnt = await pool.query(
      `with ${SUPPLIER_CTE}
       select count(*)::int as n
         from purchase_order o
         left join sup on sup.po = o.order_no
        where o.order_no not like 'LEGACY_DEFAULT%' ${filter}`,
      kw ? [tenantId, `%${kw}%`] : [tenantId],
    );

    return { items, total: cnt.rows[0]?.n ?? 0, page, pageSize };
  });

  routes.set('GET page/purchase-orders/{}', async (input) => {
    const tenantId = currentTenantId();
    const orderNo = paramsOf(input)['0'];
    if (!orderNo) throw pageFail('INVALID_ARGUMENT', '缺少采购单号', 400);

    const head = await pool.query(
      `with ${SUPPLIER_CTE}, ${PRICE_TYPE_CTE}
       select o.order_no, o.ordered_on::text as ordered_on, o.status::text as status,
              o.currency_code, coalesce(sup.nm,'') as supplier,
              coalesce(pt.pt,'1') as price_type
         from purchase_order o
         left join sup on sup.po = o.order_no
         left join pt on pt.po = o.order_no
        where o.order_no = $2`,
      [tenantId, orderNo],
    );
    if (!head.rows.length) throw pageFail('ORDER_NOT_FOUND', `采购单 ${orderNo} 不存在`, 400);

    const h = head.rows[0] as { order_no: string; ordered_on: string | null; status: string;
      currency_code: string; supplier: string; price_type: string };
    const k = scaleFor(h.price_type);

    const lines = await pool.query(
      `select l.line_no,
              coalesce(i.code,'') as item_code,
              coalesce(i.name,'') as item_name,
              l.quantity::text as quantity,
              u.code as uom,
              rev.unit_price::text as unit_price,
              rev.tax_rate::text as tax_rate,
              rev.price_basis, rev.tax_basis, rev.price_state,
              l.due_on::text as due_on,
              l.purpose, l.spec_match
         from purchase_order_line l
         left join item i on i.id = l.item_id
         left join uom u on u.id = l.uom_id
         left join purchase_commercial_revision rev
                on rev.purchase_order_line_id = l.id and rev.price_state = 'confirmed'
        where l.purchase_order_id = (select id from purchase_order where order_no = $1)
        order by l.line_no`,
      [orderNo],
    );

    return {
      orderNo: h.order_no,
      orderedOn: h.ordered_on,
      status: h.status,
      currency: h.currency_code,
      supplier: h.supplier || null,
      supplierNote: h.supplier ? null : '无收货记录，供应商不可得',
      priceType: h.price_type,
      lines: lines.rows.map((r: {
        line_no: number; item_code: string; item_name: string; quantity: string;
        uom: string | null; unit_price: string | null; tax_rate: string | null;
        price_basis: string | null; tax_basis: string | null; price_state: string | null;
        due_on: string | null; purpose: string | null; spec_match: string | null;
      }) => {
        const unit = r.unit_price === null ? null : Number(r.unit_price) / k;
        const qty = Number(r.quantity);
        return {
          lineNo: r.line_no,
          itemCode: r.item_code,
          itemName: r.item_name || null,
          quantity: qty,
          uom: r.uom,
          unitPrice: unit,
          taxRate: r.tax_rate === null ? null : Number(r.tax_rate),
          priceBasis: r.price_basis,
          taxBasis: r.tax_basis,
          priceState: r.price_state ?? 'pending',
          amount: unit === null ? null : Math.round(unit * qty * 100) / 100,
          dueOn: r.due_on,
          purpose: r.purpose,
          specMatch: r.spec_match,
          priceNote: unit === null ? '待定价（源无价）' : null,
        };
      }),
      note: h.price_type === '3'
        ? '本单 priceType=3，源单价放大 1000 倍，已按其还原'
        : null,
    };
  });

  return routes;
}
