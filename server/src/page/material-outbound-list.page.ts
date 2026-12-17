/**
 * material-outbound-list.page.ts —— 材料出库单列表（读老库 clckdml，2026-12-10）
 *
 * 为什么另建：`materials/outbound/*` 那组是**新表 CRUD**（草稿/确认/取消，读 doc store），
 * 不碰老库。而老库 `clckdml` 有 8,482 张出库单（2024-09-07 ~ 2026-11-25，金额合计 1.67 亿），
 * 全仓此前没有任何端点读它。本端点只读老库，供列表页展示。
 *
 * 数据事实（实测）：
 *   · 8,482 行 = 8,482 张出库单（一行一单）
 *   · cklx 字典在 `pubdmxx lb='CKLX'`（大写）：01 生产领用 / 02 盘亏 / 03 报废 / 04 转卖 / 05 部门领用 / 06 部门调拨
 *   · jzzt 字典在 `pubdmxx lb='JZZT'`：01 未记帐 / 02 已记帐
 *   · returnFlag 非 0 的只有 2 单（退货用符号翻转，不另开负数单）
 *   · 部门码 3/3、人员码 135/135 都能在 department / employee 命中
 *
 * ⚠️ 先前的坑（记下来避免重犯）：我第一次查字典只扫了 `records_data` 的 kind 列表就断言「老库无字典」，
 *    实际字典在 `pubdmxx` 里、且类别名是全大写 `CKLX`（不是小写 cklx）。
 *
 * 端点：GET page/material-outbound-list?keyword=&dateFrom=&dateTo=&returnOnly=1&page=&pageSize=
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface OutboundListRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MATERIAL_OUTBOUND_LIST_PAGES: OutboundListRouteDef[] = [
  { path: 'page/material-outbound-list', method: 'GET', kind: 'query' },
];

export function createMaterialOutboundListHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/material-outbound-list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = (str(query?.keyword) ?? '').trim();
    const dateFrom = (str(query?.dateFrom) ?? '').trim();
    const dateTo = (str(query?.dateTo) ?? '').trim();
    const returnOnly = (str(query?.returnOnly) ?? '') === '1';
    const tenantId = currentTenantId();

    const where: string[] = ["d.tenant_id=$1", "d.kind='legacy.full.clckdml'"];
    const args: unknown[] = [tenantId];
    if (keyword) { args.push(`%${keyword}%`); where.push(`coalesce(d.doc->>'ckdh','') ilike $${args.length}`); }
    if (dateFrom) { args.push(dateFrom); where.push(`left(d.doc->>'lysj',10) >= $${args.length}`); }
    if (dateTo) { args.push(dateTo); where.push(`left(d.doc->>'lysj',10) <= $${args.length}`); }
    if (returnOnly) where.push(`coalesce(nullif(d.doc->>'returnFlag','')::numeric,0) <> 0`);

    // 2026-12-10：按部门领用汇总（groupBy=dept）。
    // 为什么有这个分支：实测出库单没有工单号、结算单只有 2 张，这两条链都断；
    // 唯独「出库部门 + 领用部门 + 领用人」是齐全的（部门 3/3、人员 135/135 全命中），
    // 按部门汇总金额是老库能真实算出来的唯一口径。
    if ((str(query?.groupBy) ?? '') === 'dept') {
      const byDept = await pool.query<{ dept: string; bills: string; amt: string; first: string; last: string }>(
        `select coalesce(odb.name,'（未关联部门）') dept,
                count(*)::text bills,
                coalesce(sum(coalesce(nullif(d.doc->>'je','')::numeric,0)),0)::text amt,
                coalesce(min(left(d.doc->>'lysj',10)),'') first,
                coalesce(max(left(d.doc->>'lysj',10)),'') last
           from records_data d
           left join department odb on odb.tenant_id = d.tenant_id and odb.code = btrim(d.doc->>'ckbmdm')
          where ${where.join(' and ')}
          group by 1
          order by sum(coalesce(nullif(d.doc->>'je','')::numeric,0)) desc`,
        args);
      return {
        items: byDept.rows.map((r) => ({
          dept: r.dept, billCount: Number(r.bills), amount: Number(r.amt),
          firstDate: r.first, lastDate: r.last,
        })),
        total: byDept.rows.length,
        amountTotal: byDept.rows.reduce((a, r) => a + Number(r.amt), 0),
        groupBy: 'dept',
        page, pageSize,
        note: '按出库部门汇总（clckdml）。出库单不携带工单号，也不与结算单挂钩，'
          + '所以「按工单核算材料成本」做不出来；按部门领用汇总是最老的账上能算的唯一口径。',
      };
    }

    const rows = await pool.query<{
      ckdh: string; cklx: string; cklx_name: string; jzzt: string; jzzt_name: string;
      je: string; lysj: string; out_dept: string; in_dept: string; picker: string;
      return_flag: string; bz: string;
    }>(
      `select coalesce(d.doc->>'ckdh','') ckdh,
              coalesce(d.doc->>'cklx','') cklx,
              coalesce(ct.doc->>'msxx','') cklx_name,
              coalesce(d.doc->>'jzzt','') jzzt,
              coalesce(jt.doc->>'msxx','') jzzt_name,
              coalesce(nullif(d.doc->>'je','')::numeric,0)::text je,
              coalesce(left(d.doc->>'lysj',10),'') lysj,
              coalesce(odb.name,'') out_dept,
              coalesce(idb.name,'') in_dept,
              coalesce(e.name,'') picker,
              coalesce(d.doc->>'returnFlag','') return_flag,
              coalesce(d.doc->>'bz','') bz
         from records_data d
         left join department odb on odb.tenant_id = d.tenant_id and odb.code = btrim(d.doc->>'ckbmdm')
         left join department idb on idb.tenant_id = d.tenant_id and idb.code = btrim(d.doc->>'lybmdm')
         left join employee e on e.tenant_id = d.tenant_id and e.code = btrim(d.doc->>'lxrdm')
         left join records_data ct on ct.tenant_id = d.tenant_id and ct.kind='legacy.full.pubdmxx'
              and ct.doc->>'lb'='CKLX' and ct.doc->>'id' = btrim(d.doc->>'cklx')
         left join records_data jt on jt.tenant_id = d.tenant_id and jt.kind='legacy.full.pubdmxx'
              and jt.doc->>'lb'='JZZT' and jt.doc->>'id' = btrim(d.doc->>'jzzt')
        where ${where.join(' and ')}
        order by left(d.doc->>'lysj',10) desc nulls last, d.doc->>'ckdh' desc
        offset $${args.length + 1} limit $${args.length + 2}`,
      [...args, (page - 1) * pageSize, pageSize]);

    const agg = await pool.query<{ c: string; amt: string; ret: string; d1: string; d2: string }>(
      `select count(*)::text c,
              coalesce(sum(coalesce(nullif(d.doc->>'je','')::numeric,0)),0)::text amt,
              count(*) filter (where coalesce(nullif(d.doc->>'returnFlag','')::numeric,0) <> 0)::text ret,
              coalesce(min(left(d.doc->>'lysj',10)),'') d1,
              coalesce(max(left(d.doc->>'lysj',10)),'') d2
         from records_data d where ${where.join(' and ')}`, args);

    return {
      items: rows.rows.map((r) => ({
        outboundNo: r.ckdh,
        typeCode: r.cklx,
        typeName: r.cklx_name || '',
        settleCode: r.jzzt,
        settleName: r.jzzt_name || '',
        amount: Number(r.je),
        pickedOn: r.lysj,
        outDept: r.out_dept,
        inDept: r.in_dept,
        picker: r.picker,
        isReturn: Number(r.return_flag || 0) !== 0,
        remark: r.bz,
      })),
      total: Number(agg.rows[0]?.c ?? 0),
      amountTotal: Number(agg.rows[0]?.amt ?? 0),
      returnCount: Number(agg.rows[0]?.ret ?? 0),
      dateRange: { from: agg.rows[0]?.d1 ?? '', to: agg.rows[0]?.d2 ?? '' },
      page, pageSize,
      note: '现有数据 clckdml（一行一单）。出库类型与记账状态按 pubdmxx 字典翻译（CKLX / JZZT）；'
        + '字典缺失的代码原样返回空名称，不推断。本端点只读，不产生任何出库或库存变动。',
    };
  });

  return routes;
}
