/**
 * material-inbound-list.page.ts —— 老库材料入库单列表（读 clrkdml/clrkdnr，2026-12-10）
 *
 * 为什么不直接改 material-inbound.page.ts：那组是**新表 CRUD**（materials/inbound/draft|confirm|cancel，读 doc store），
 * 与老库无关。老库 clrkdml 4,610 张 / clrkdnr 9,808 行此前没有任何端点读，本端点只做**只读列表**。
 *
 * 数据事实（实测 + 沿用 material-inbound.page.ts 已查明的结论）：
 *   · 头表：rkdh 单号 / gysdm 供应商 / rksj 入库时间 / je 金额 / djlx 类型 / jzzt 记账 / fphm 发票号 / zdr 制单人
 *   · 明细：cldm 材料 / ph 批号 / sl 数量 / dj 单价 / je 金额 / tax 税率 / se 税额 / cgdh 采购单 / shdh 送货单
 *   · 字典（pubdmxx）：RKDXLX 01 外购外协 / 02 内部调拨；JZZT 01 未记帐 / 02 已记帐
 *   · **状态字段 rkms/jzzt/rkdzt/rkly/wllx 在老库 4,610 行里全是单一常量**（01/01/01/01/02），从未流转
 *     → 所以页面上所有单会显示同一个状态，这是老库事实，不是接口 bug
 *   · 退货用 returnFlag=1 符号翻转（4 单），不另开负数单
 *
 * 端点：
 *   GET page/material-inbound-list?keyword=&page=&pageSize=   按单聚合的列表
 *   GET page/material-inbound-list?inboundNo=xxx              该单明细
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface InboundListRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MATERIAL_INBOUND_LIST_PAGES: InboundListRouteDef[] = [
  { path: 'page/material-inbound-list', method: 'GET', kind: 'query' },
];

export function createMaterialInboundListHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/material-inbound-list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = (str(query?.keyword) ?? '').trim();
    const inboundNo = (str(query?.inboundNo) ?? '').trim();
    const tenantId = currentTenantId();

    // ── 单张明细 ──
    if (inboundNo) {
      const lines = await pool.query(
        `select coalesce(doc->>'cldm','') cldm,
                coalesce(doc->>'ph','') ph,
                coalesce(nullif(doc->>'sl','')::numeric,0)::text sl,
                coalesce(nullif(doc->>'dj','')::numeric,0)::text dj,
                coalesce(nullif(doc->>'je','')::numeric,0)::text je,
                coalesce(doc->>'tax','') tax,
                coalesce(nullif(doc->>'se','')::numeric,0)::text se,
                coalesce(doc->>'cgdh','') cgdh,
                coalesce(doc->>'shdh','') shdh,
                coalesce(doc->>'cx','') cx
           from records_data
          where tenant_id=$1 and kind='legacy.full.clrkdnr' and btrim(doc->>'rkdh')=$2
          order by coalesce(nullif(doc->>'cx','')::numeric,0)`, [tenantId, inboundNo]);
      const head = await pool.query(
        `select coalesce(h.doc->>'gysdm','') gysdm,
                case when bp.code like 'LEGACY_DEFAULT%' then '' else coalesce(bp.name,'') end supplier,
                coalesce(left(h.doc->>'rksj',19),'') rksj,
                coalesce(nullif(h.doc->>'je','')::numeric,0)::text je,
                coalesce(h.doc->>'djlx','') djlx_code,
              coalesce(t.doc->>'msxx','') djlx_name,
                coalesce(j.doc->>'msxx','') jzzt_name,
                coalesce(h.doc->>'fphm','') fphm,
                case when e.code like 'LEGACY_DEFAULT%' then '' else coalesce(e.name,'') end zdr_name
           from records_data h
           left join business_partner bp on bp.tenant_id=h.tenant_id and bp.code=btrim(h.doc->>'gysdm')
           left join employee e on e.tenant_id=h.tenant_id and e.code=btrim(h.doc->>'zdr')
           left join records_data t on t.tenant_id=h.tenant_id and t.kind='legacy.full.pubdmxx' and t.doc->>'lb'='RKDXLX' and t.doc->>'id'=btrim(h.doc->>'djlx')
           left join records_data j on j.tenant_id=h.tenant_id and j.kind='legacy.full.pubdmxx' and j.doc->>'lb'='JZZT' and j.doc->>'id'=btrim(h.doc->>'jzzt')
          where h.tenant_id=$1 and h.kind='legacy.full.clrkdml' and btrim(h.doc->>'rkdh')=$2 limit 1`,
        [tenantId, inboundNo]);
      const h = head.rows[0];
      if (!h && lines.rowCount === 0) return { inboundNo, head: null, lines: [], note: '该入库单号在现有两张表里都没有记录' };
      return {
        inboundNo,
        head: h ? {
          supplierCode: h.gysdm, supplierName: h.supplier, receivedAt: h.rksj, amount: Number(h.je),
          typeCode: h.djlx_code, typeName: h.djlx_name, settleName: h.jzzt_name,
          invoiceNo: h.fphm, makerName: h.zdr_name,
        } : null,
        lines: (lines.rows as any[]).map((r) => ({
          materialCode: r.cldm, batchNo: r.ph, quantity: Number(r.sl), unitPrice: Number(r.dj),
          amount: Number(r.je), taxRate: r.tax === '' ? null : Number(r.tax), taxAmount: Number(r.se),
          purchaseOrderNo: r.cgdh, deliveryNoteNo: r.shdh,
        })),
        note: '明细来自 clrkdnr，按 cx 行序排序。供应商与制单人已关联；类型/记账状态按 pubdmxx 字典翻译。',
      };
    }

    // ── 列表 ──
    const where: string[] = ["h.tenant_id=$1", "h.kind='legacy.full.clrkdml'"];
    const args: unknown[] = [tenantId];
    if (keyword) {
      args.push(`%${keyword}%`);
      where.push(`(coalesce(h.doc->>'rkdh','') ilike $${args.length} or coalesce(bp.name,'') ilike $${args.length})`);
    }

    const rows = await pool.query(
      `select coalesce(h.doc->>'rkdh','') rkdh,
              case when bp.code like 'LEGACY_DEFAULT%' then '' else coalesce(bp.name,'') end supplier,
              coalesce(left(h.doc->>'rksj',10),'') rksj,
              coalesce(nullif(h.doc->>'je','')::numeric,0)::text je,
              coalesce(t.doc->>'msxx','') djlx_name,
              coalesce(h.doc->>'djlx','') djlx_code,
              coalesce(j.doc->>'msxx','') jzzt_name,
              coalesce(h.doc->>'returnFlag','') ret,
              (select count(*) from records_data d
                where d.tenant_id=h.tenant_id and d.kind='legacy.full.clrkdnr'
                  and btrim(d.doc->>'rkdh')=btrim(h.doc->>'rkdh'))::text lines
         from records_data h
         left join business_partner bp on bp.tenant_id=h.tenant_id and bp.code=btrim(h.doc->>'gysdm')
         left join records_data t on t.tenant_id=h.tenant_id and t.kind='legacy.full.pubdmxx' and t.doc->>'lb'='RKDXLX' and t.doc->>'id'=btrim(h.doc->>'djlx')
         left join records_data j on j.tenant_id=h.tenant_id and j.kind='legacy.full.pubdmxx' and j.doc->>'lb'='JZZT' and j.doc->>'id'=btrim(h.doc->>'jzzt')
        where ${where.join(' and ')}
        order by left(h.doc->>'rksj',10) desc nulls last, h.doc->>'rkdh' desc
        offset $${args.length + 1} limit $${args.length + 2}`,
      [...args, (page - 1) * pageSize, pageSize]);

    const agg = await pool.query(
      `select count(*)::text c,
              coalesce(sum(coalesce(nullif(h.doc->>'je','')::numeric,0)),0)::text amt,
              coalesce(min(left(h.doc->>'rksj',10)),'') d1,
              coalesce(max(left(h.doc->>'rksj',10)),'') d2,
              count(*) filter (where coalesce(nullif(h.doc->>'returnFlag','')::numeric,0) <> 0)::text ret
         from records_data h
         left join business_partner bp on bp.tenant_id=h.tenant_id and bp.code=btrim(h.doc->>'gysdm')
        where ${where.join(' and ')}`, args);
    const a: any = agg.rows[0];

    return {
      items: (rows.rows as any[]).map((r) => ({
        inboundNo: r.rkdh, supplierName: r.supplier, receivedOn: r.rksj, amount: Number(r.je),
        typeCode: r.djlx_code, typeName: r.djlx_name, settleName: r.jzzt_name,
        lineCount: Number(r.lines), isReturn: Number(r.ret || 0) !== 0,
      })),
      total: Number(a?.c ?? 0),
      amountTotal: Number(a?.amt ?? 0),
      returnCount: Number(a?.ret ?? 0),
      dateRange: { from: a?.d1 ?? '', to: a?.d2 ?? '' },
      page, pageSize,
      note: '入库单头来自现有数据 clrkdml（一行一单）。现有的状态字段（类型/记账/入库方式/物料类型）'
        + '实测全是单一常量、从未流转，所以所有单显示同一状态——这是现有数据事实，不是接口问题。'
        + '本端点只读，不产生任何入库或库存变动；与 /page/warehouseReceiving（新表）不是同一份数据。'
        + '注意：djlx 实测取值 0/1，而字典 RKDXLX 的编码是 01/02，值域对不上，故 typeName 留空、只给 typeCode，不猜对应关系。',
    };
  });

  return routes;
}
