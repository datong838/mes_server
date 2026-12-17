/**
 * purchase-need-coverage.page.ts —— 采购需求与到货覆盖（2026-12-10）
 *
 * 页面 `/page/aluminium-exposure` 的设计是「采购需求 → 覆盖资料 → 套保台账」三段。
 * 原来接的 `aluminium-exposure` 端点给的是**铝价/基差/持仓日序列**（2,931 行），对象不同。
 * 真正对得上「需求」的是老库 `materialNeedDetails`（物料需求明细 9,408 行）：
 *   cldm 材料代码 / needQuantity 需求数量 / auditQuantity 审核数量 / getedQuantity 已到数量
 *   needDate 需求日期 / sqdh 申请单号 / iState 状态
 *
 * **不敢换算成吨**：needQuantity 的计量单位是材料档案 `pubclxx.jldw`（件），核算单位是 `hsdw`（KG），
 * 两者之间要「单件重量」，而 `pubclxx.zlbz`（单重）实测为空。所以本端点只报**原始计量单位的数量**，
 * 并把单位一起带出来，不编吨数。
 *
 * 覆盖（库存/在途）与套保台账：老库没有对应表 → 端点不返回，页面写「来源缺失」。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface PurchaseNeedRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PURCHASE_NEED_PAGES: PurchaseNeedRouteDef[] = [
  { path: 'page/purchase-need-coverage', method: 'GET', kind: 'query' },
];

export function createPurchaseNeedHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/purchase-need-coverage', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const topN = Math.min(50, num(query?.top, 10));

    // 按月汇总：需求行数 / 需求数量 / 已到数量（全部用材料自身计量单位）
    const byMonth = await pool.query(
      `select left(coalesce(doc->>'needDate',''),7) mth,
              count(*)::int lines,
              coalesce(sum(nullif(doc->>'needQuantity','')::numeric),0) need_qty,
              coalesce(sum(nullif(doc->>'getedQuantity','')::numeric),0) got_qty
         from records_data
        where tenant_id=$1 and kind='legacy.full.materialNeedDetails'
          and coalesce(doc->>'needDate','') <> ''
        group by 1 order by 1 desc limit 12`, [tenantId]);

    // 需求最多的材料（带名称与计量单位）
    const topMat = await pool.query(
      `with n as (
         select btrim(doc->>'cldm') cldm,
                coalesce(sum(nullif(doc->>'needQuantity','')::numeric),0) qty,
                count(*)::int lines
           from records_data
          where tenant_id=$1 and kind='legacy.full.materialNeedDetails'
            and coalesce(doc->>'cldm','') <> ''
          group by 1)
       select n.cldm, n.qty, n.lines,
              coalesce(c.doc->>'clmc','') name,
              coalesce(c.doc->>'jldw','') unit
         from n left join records_data c
           on c.tenant_id=$1 and c.kind='legacy.full.pubclxx' and btrim(c.doc->>'cldm')=n.cldm
        order by n.qty desc limit $2`, [tenantId, topN]);

    // **不能把不同单位直接相加**：同一张需求表里既有「kg」也有「件」，18.8M 这种合计是无意义的。
    // 所以按计量单位分组给数，页面上分组展示。
    const byUnit = await pool.query(
      `with n as (
         select btrim(doc->>'cldm') cldm,
                coalesce(sum(nullif(doc->>'needQuantity','')::numeric),0) qty,
                count(*)::int lines
           from records_data
          where tenant_id=$1 and kind='legacy.full.materialNeedDetails'
            and coalesce(doc->>'cldm','') <> ''
          group by 1)
       select coalesce(nullif(c.doc->>'jldw',''),'(未标)') unit,
              sum(n.qty) qty, sum(n.lines)::int lines
         from n left join records_data c
           on c.tenant_id=$1 and c.kind='legacy.full.pubclxx' and btrim(c.doc->>'cldm')=n.cldm
        group by 1 order by 2 desc`, [tenantId]);

    const tot = await pool.query<{ lines: string; need: string; got: string }>(
      `select count(*)::text lines,
              coalesce(sum(nullif(doc->>'needQuantity','')::numeric),0)::text need,
              coalesce(sum(nullif(doc->>'getedQuantity','')::numeric),0)::text got
         from records_data where tenant_id=$1 and kind='legacy.full.materialNeedDetails'`,
      [tenantId]);
    const t = tot.rows[0];

    return {
      needLines: Number(t?.lines ?? 0),
      needQtyTotal: Math.round(Number(t?.need ?? 0) * 100) / 100,
      arrivedQtyTotal: Math.round(Number(t?.got ?? 0) * 100) / 100,
      byMonth: byMonth.rows.map((x: any) => ({
        month: x.mth,
        lines: Number(x.lines ?? 0),
        needQty: Math.round(Number(x.need_qty ?? 0) * 100) / 100,
        arrivedQty: Math.round(Number(x.got_qty ?? 0) * 100) / 100,
      })),
      // 铝材口径单独算：kg / KG / 吨 是同一维度（吨 ×1000 折 kg），其余单位（个/只/片…）不能相加。
      aluminiumKg: (() => {
        let kg = 0;
        for (const r of byUnit.rows as any[]) {
          const u = String(r.unit || '').toLowerCase();
          if (u === 'kg') kg += Number(r.qty ?? 0);
          else if (u === '吨') kg += Number(r.qty ?? 0) * 1000;
        }
        return Math.round(kg * 100) / 100;
      })(),
      byUnit: byUnit.rows.map((x: any) => ({
        unit: x.unit, qty: Math.round(Number(x.qty ?? 0) * 100) / 100, lines: Number(x.lines ?? 0),
      })),
      topMaterials: topMat.rows.map((x: any) => ({
        materialCode: x.cldm,
        name: x.name || '',
        unit: x.unit || '',
        needQty: Math.round(Number(x.qty ?? 0) * 100) / 100,
        lines: Number(x.lines ?? 0),
      })),
      unitNote: '数量单位 = 材料档案 pubclxx.jldw；**同一张表里 kg 与「件」混在一起，合计不能相加**，所以按单位分组给数。'
        + '两者换算需要单件重量，而 pubclxx.zlbz 实测为空 —— 所以本接口**只给原始单位数量，不给吨**。',
      coverageNote: '覆盖（库存/在途）与套保台账现有数据没有对应表：库存表 wlGyStore 记的是型材结存不是铝锭，'
        + 'cjAlPrice 是价格序列不是持仓。这两块页面按「来源缺失」展示。',
    };
  });

  return routes;
}
