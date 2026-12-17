/**
 * spec-masters.page.ts —— 产品规格页五类基础主档真实口径（2026-12-11 R1）
 *
 * /page/product-specification 的工作区自证「不请求真实服务」：单位 units 5 条
 * （DEMO-UOM-MM / DEMO-UOM-M / DEMO-UOM-KG / DEMO-UOM-PIECE / DEMO-UOM-UM）、
 * 基线物料 DEMO-ITEM-REFERENCE-6063、客户 DEMO-CUSTOMER-A 全部硬编码；
 * 而库里这些主档都有真数据，本端点把它们开出来给页面接。
 *
 * 库里真实情况（2026-12-11 逐表 count + 实测，不猜）：
 *   uom 53 行（count 41 / mass 8 / length 2 / volume 1 / time 1；含 LEGACY_DEFAULT_uom 1 行，需过滤）
 *   item 6,497 行（active 6,317 / inactive 180）
 *   product_spec 10,473 行（item_id 全部非空）
 *   product_spec_revision 329,493 行
 *   business_partner 648 行
 *   item_uom_conversion 4,926 行 —— 只有 17 行 from_uom<>to_uom 且 factor<>0 是可用换算，
 *     其余 4,909 行是 from=to 且 factor=0 的迁移占位
 *   engineering_parameter_definition / _revision / _value 各 0 行（参数定义无真数据）
 *   document 2 行 / document_revision 1 行（图纸原件基本没有）
 *
 * 端点：
 *   GET page/spec-masters           → uoms / items(分页) / partners / conversions / summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface SpecMastersRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SPEC_MASTERS_PAGES: SpecMastersRouteDef[] = [
  { path: 'page/spec-masters', method: 'GET', kind: 'query' },
];

export function createSpecMastersHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/spec-masters', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 100)));

    // 单位：真表 uom，过滤迁移占位串（LEGACY_DEFAULT_*）
    const uoms = await pool.query<Record<string, string>>(
      `select id::text as id, code, name, dimension,
              scale_digits::text as "scaleDigits", row_version::text as version
         from uom
        where tenant_id = $1 and code not like 'LEGACY!_DEFAULT%' escape '!'
        order by dimension, code`,
      [tenantId],
    );

    // 物料：真表 item，只取 active
    const items = await pool.query<Record<string, string>>(
      `select id::text as id, code, name, item_kind as "itemKind",
              category_code as "categoryCode", primary_uom_id::text as "primaryUomId",
              tracking_mode as "trackingMode"
         from item
        where tenant_id = $1 and status = 'active'
        order by code
        limit $2 offset $3`,
      [tenantId, pageSize, (page - 1) * pageSize],
    );

    const counts = await pool.query<Record<string, string>>(
      `select
         (select count(*) from item where tenant_id = $1 and status = 'active')::text       as item_active,
         (select count(*) from product_spec where tenant_id = $1)::text                     as product_specs,
         (select count(*) from product_spec_revision where tenant_id = $1)::text            as spec_revisions,
         (select count(*) from business_partner where tenant_id = $1)::text                 as partners,
         (select count(*) from item_uom_conversion
            where tenant_id = $1 and from_uom_id <> to_uom_id and factor <> 0)::text        as conversions,
         (select count(*) from engineering_parameter_definition where tenant_id = $1)::text as parameter_defs,
         (select count(*) from document where tenant_id = $1)::text                         as documents`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    // 客户：真表 business_partner
    const partners = await pool.query<Record<string, string>>(
      `select id::text as id, code, name from business_partner
        where tenant_id = $1 order by code limit 200`,
      [tenantId],
    );

    // 可用换算：只有 from<>to 且 factor<>0 的 17 行是真依据
    const conversions = await pool.query<Record<string, string>>(
      `select conv.id::text as id, conv.item_id::text as "itemId",
              i.code as "itemCode", i.name as "itemName",
              fu.code as "fromCode", tu.code as "toCode",
              conv.factor::text as factor, conv.basis,
              conv.valid_from::text as "validFrom"
         from item_uom_conversion conv
         join uom fu on fu.id = conv.from_uom_id
         join uom tu on tu.id = conv.to_uom_id
         left join item i on i.id = conv.item_id
        where conv.tenant_id = $1 and conv.from_uom_id <> conv.to_uom_id and conv.factor <> 0
        order by i.code
        limit 200`,
      [tenantId],
    );

    return {
      uoms: uoms.rows,
      items: {
        items: items.rows,
        total: Number(c.item_active ?? 0),
        page,
        pageSize,
      },
      partners: partners.rows,
      conversions: conversions.rows,
      summary: {
        uoms: uoms.rowCount ?? 0,
        items: Number(c.item_active ?? 0),
        productSpecs: Number(c.product_specs ?? 0),
        specRevisions: Number(c.spec_revisions ?? 0),
        partners: Number(c.partners ?? 0),
        conversions: Number(c.conversions ?? 0),
        parameterDefinitions: Number(c.parameter_defs ?? 0),
        documents: Number(c.documents ?? 0),
      },
      note: '单位表 53 行、过滤 1 条迁移占位后可用 52 条；物料 6,317 条（active）、产品规格 10,473 条、'
        + '规格版本 329,493 行、商业伙伴 648 个、可用物料换算 17 条都是现有数据实算；参数定义 0 行、图纸原件 2 份，'
        + '这两类没有真数据，页面按空态显示，不补样例。',
    };
  });

  return routes;
}
