/**
 * material-consumption.page.ts —— 物料消耗统计（2026-12-08，数据契约卡 07）
 *
 * 为什么另起端点而不改既有的 `page/material-consumption`：
 *   既有端点被 `/stock/material-consumption`（Live 页）使用，输出字段固定；
 *   本页需要「领用/退料/净耗/期间/部门维度」，字段与口径都不同。另起可零回归风险。
 *
 * 数据源 `legacy.full.clckdnr`（31,814 行）实测：
 *   · `sl` 数量 99.99% 有值、`cldm`/`ckbmdm`/`lyrj`(lysj) 100%
 *   · `hssl`（回损）> 0 占 18.2%，语义按「退料」使用**尚未经业务确认**（cklx 无独立退料类型），
 *     故返回里带 `returnSemantics: 'assumed_from_hssl'`，页面须标「口径待确认」。
 *   · `sqdh` 全空 → 不提供申请单追溯
 *
 * 单位纪律（契约卡 07 口径 2）：不同物料单位不同，**禁止跨单位求和**。
 *   部门维度按单位分组返回 `unitBreakdown`，并给 `mixedUnit` 标记。
 *
 * 端点：GET page/material-consumption-v2?groupBy=material|dept&period=YYYY-MM&page&pageSize&keyword
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { materialInfoMap } from './material-names.js';

export interface MatConsRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MATERIAL_CONSUMPTION_V2_PAGES: MatConsRouteDef[] = [
  { path: 'page/material-consumption-v2', method: 'GET', kind: 'query' },
];

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createMaterialConsumptionV2Handlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/material-consumption-v2', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const kw = str(query?.keyword);
    const period = str(query?.period); // 'YYYY-MM' 或空
    const groupBy = str(query?.groupBy) === 'dept' ? 'dept' : 'material';
    const tenantId = currentTenantId();
    const offset = (page - 1) * pageSize;

    // 参数装配：$1 租户，$2 期间（'' 表示不过滤）
    const params: unknown[] = [tenantId, period ? `${period}%` : ''];
    let kwClause = '';
    if (kw) {
      params.push(`%${kw}%`);
      kwClause = groupBy === 'dept'
        ? `and coalesce(doc->>'ckbmdm','') ilike $3`
        : `and coalesce(doc->>'cldm','') ilike $3`;
    }
    const limIdx = `$${params.length + 1}`;
    const offIdx = `$${params.length + 2}`;
    params.push(pageSize, offset);

    const periodClause = `and ($2 = '' or coalesce(doc->>'lysj','') like $2)`;
    const baseWhere = `from records_data
       where tenant_id = $1::uuid and kind = 'legacy.full.clckdnr' ${periodClause} ${kwClause}`;

    // 单位映射：clckdnr 无单位字段（实测无 jldw），必须从物料主数据取
    // pubclxx.jldw 4,926/4,926 = 100% 有值；型材回退 wlmz
    const unitR = await pool.query<{ cldm: string; jldw: string }>(
      `select cldm, jldw from (
         select doc->>'cldm' cldm, nullif(doc->>'jldw','') jldw from records_data
          where tenant_id = $1::uuid and kind = 'legacy.full.pubclxx'
         union all
         select doc->>'wlmz' cldm, nullif(doc->>'jldw','') jldw from records_data
          where tenant_id = $1::uuid and kind = 'legacy.full.wlmz'
       ) t where jldw is not null`,
      [tenantId],
    );
    const unitMap = new Map<string, string>();
    for (const x of unitR.rows) if (!unitMap.has(x.cldm)) unitMap.set(x.cldm, x.jldw);

    if (groupBy === 'dept') {
      // 部门维度：按部门 + 单位分组，避免跨单位求和
      // 先按 部门+物料 聚合（源表无单位），再用主数据单位在 JS 内合并成 部门+单位
      const r = await pool.query<{ dept: string; cldm: string; qty: string; ret: string; cnt: string }>(
        `select coalesce(doc->>'ckbmdm','') dept,
                coalesce(doc->>'cldm','') cldm,
                coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty,
                coalesce(sum(nullif(doc->>'hssl','')::numeric),0)::text ret,
                count(*)::text cnt
           ${baseWhere}
          group by 1,2`,
        params.slice(0, params.length - 2),
      );
      type Acc = { department: string; units: Map<string, { inQty: number; returnQty: number }>; ticketCount: number; skus: Set<string> };
      const byDept = new Map<string, Acc>();
      for (const x of r.rows) {
        const acc = byDept.get(x.dept) ?? { department: x.dept, units: new Map(), ticketCount: 0, skus: new Set<string>() };
        const uom = unitMap.get(x.cldm) ?? '(单位未知)';
        const u = acc.units.get(uom) ?? { inQty: 0, returnQty: 0 };
        u.inQty += Number(x.qty);
        u.returnQty += Number(x.ret);
        acc.units.set(uom, u);
        acc.ticketCount += Number(x.cnt);
        acc.skus.add(x.cldm);
        byDept.set(x.dept, acc);
      }
      const allItems = [...byDept.values()].map((d) => {
        const unitBreakdown = [...d.units.entries()].map(([uom, v]) => ({
          uom, inQty: round2(v.inQty), returnQty: round2(v.returnQty), netQty: round2(v.inQty - v.returnQty),
        })).sort((a, b) => b.inQty - a.inQty);
        const mixed = unitBreakdown.length > 1;
        const main = unitBreakdown[0];
        const unknown = unitBreakdown.some((u) => u.uom === '(单位未知)');
        return {
          department: d.department,
          inQty: mixed ? null : main.inQty,
          returnQty: mixed ? null : main.returnQty,
          netQty: mixed ? null : main.netQty,
          uom: mixed ? null : main.uom,
          mixedUnit: mixed,
          unitBreakdown,
          ticketCount: d.ticketCount,
          skuCount: d.skus.size,
          note: mixed
            ? `含 ${unitBreakdown.length} 种单位，禁止合并求和；见 unitBreakdown`
            : unknown ? '部分物料在主数据中无单位，合计可能混入未知单位' : null,
        };
      });
      const items = allItems.slice(offset, offset + pageSize);
      return {
        items, total: allItems.length, page, pageSize,
        groupBy, period: period || null,
        returnSemantics: 'assumed_from_hssl',
        note: '退料按 hssl（回损）口径计算，源系统无独立退料单据，语义待业务确认；不同单位禁止合并求和。',
      };
    }

    // 物料维度
    const r = await pool.query<{ cldm: string; qty: string; ret: string; cnt: string; depts: string; last: string; uom: string }>(
      `select coalesce(doc->>'cldm','') cldm,
              coalesce(sum(nullif(doc->>'sl','')::numeric),0)::text qty,
              coalesce(sum(nullif(doc->>'hssl','')::numeric),0)::text ret,
              count(*)::text cnt,
              count(distinct coalesce(doc->>'ckbmdm',''))::text depts,
              max(coalesce(doc->>'lysj','')) last,
              coalesce(max(nullif(doc->>'jldw','')),'') uom
         ${baseWhere}
        group by 1
        order by 2 desc
        limit ${limIdx} offset ${offIdx}`,
      params,
    );

    const infoMap = await materialInfoMap(pool);
    // 单价：最近一次有效采购价（与既有端点同口径 A，不另造）
    const priceR = await pool.query<{ cldm: string; price: string }>(
      `select cldm, price from (
         select coalesce(doc->>'cldm','') cldm,
                coalesce(nullif(doc->>'cgxj','')::numeric, 0) price,
                row_number() over (
                  partition by coalesce(doc->>'cldm','')
                  order by coalesce(nullif(doc->>'zdrq',''), nullif(doc->>'lastMakeDate',''), '') desc
                ) rn
           from records_data
          where tenant_id = $1::uuid and kind = 'legacy.full.cljhcgdnr'
            and coalesce(nullif(doc->>'cgxj','')::numeric, 0) > 0
       ) t where rn = 1`,
      [tenantId],
    );
    const priceMap = new Map(priceR.rows.map((x) => [x.cldm, Number(x.price)]));

    const items = r.rows.map((x) => {
      const inQty = round2(Number(x.qty));
      const retQty = round2(Number(x.ret));
      const net = round2(inQty - retQty);
      const price = priceMap.get(x.cldm);
      const info = infoMap.get(x.cldm);
      return {
        materialCode: x.cldm,
        materialName: info?.name ?? '',
        category: (info as { category?: string } | undefined)?.category ?? null,
        uom: unitMap.get(x.cldm) ?? (x.uom || null),
        inQty,
        returnQty: retQty,
        netQty: net,
        unitPrice: price ?? null,
        amount: price === undefined ? null : round2(net * price),
        ticketCount: Number(x.cnt),
        departmentCount: Number(x.depts),
        lastConsumedAt: x.last || null,
        amountNote: price === undefined ? '无采购价，金额不可得' : null,
      };
    });

    const cnt = await pool.query<{ c: string }>(
      `select count(distinct coalesce(doc->>'cldm',''))::text c ${baseWhere}`, params.slice(0, params.length - 2),
    );

    return {
      items, total: Number(cnt.rows[0]?.c ?? 0), page, pageSize,
      groupBy, period: period || null,
      returnSemantics: 'assumed_from_hssl',
      note: '退料按 hssl（回损）口径计算，源系统无独立退料单据，语义待业务确认。',
    };
  });

  return routes;
}
