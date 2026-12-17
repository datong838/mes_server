/**
 * subcontract-bill.page.ts —— 委外加工单（头 outDoBillCata + 体 outDoBillDet，2026-12-10）
 *
 * 为什么建：服务端此前没有任何端点读这两张表（78 张未用老表之二）。
 *
 * 数据事实（实测）：
 *   · 表头 outDoBillCata 1,296 行 = 1,296 张单；表体 outDoBillDet 6,134 行
 *   · **表头 totalAmount 合计 = 表体 Amount 合计 = 144,649,613.30，逐单差额全 0**（对账通过）
 *   · billNO 是业务单号（2026020031 形态）；docBillNo 是外部单据号（20 位，1,288/1,296 有值）
 *   · billDate / makePerson / billKhdm 三字段 100% 填充；制单人 3/3 命中 employee.code
 *   · 客户码 191/191 命中 business_partner.code
 *   · sourceType 实测七种（pubdmxx 无字典）→ 原样返回代码，不推断
 *
 * 设计取舍：以**表头为主表**、表体只做聚合补充。
 *   理由：金额/日期/制单人/客户都在表头，明细聚合可能因缺行而偏；表头是单据级的权威来源。
 *
 * 端点：GET page/subcontract-bill?keyword=&page=&pageSize=
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface SubcontractBillRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SUBCONTRACT_BILL_PAGES: SubcontractBillRouteDef[] = [
  { path: 'page/subcontract-bill', method: 'GET', kind: 'query' },
];

export function createSubcontractBillHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/subcontract-bill', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = (str(query?.keyword) ?? '').trim();
    const tenantId = currentTenantId();

    // ?stage=receipt | issue —— 委外链的另两段：入库（收回）/ 出库（发出）
    // 数据：入库 outDoRkdCata 1,985 单 / outDoRkDetails 9,063 行；出库 outDoCkdCata 1,697 单 / outDoCkDetails 6,961 行
    // 口径：入库侧已全量对账（数量×单价 = 表头金额，逐单差 0）；出库侧未做金额对账，只给数量与重量，不给金额。
    const stage = (str(query?.stage) ?? '').trim();
    if (stage === 'receipt' || stage === 'issue') {
      const isRk = stage === 'receipt';
      const headKind = isRk ? 'legacy.full.outDoRkdCata' : 'legacy.full.outDoCkdCata';
      const rows = await pool.query<{
        no: string; sup: string; sup_name: string; d: string; qty: string; wt: string; amt: string; maker: string;
      }>(
        `select coalesce(h.doc->>'djbh','') no,
                coalesce(btrim(h.doc->>'gysdm'),'') sup,
                coalesce(bp.name,'') sup_name,
                coalesce(left(h.doc->>'fsrq',10),'') d,
                coalesce(nullif(h.doc->>'iQuantity','')::numeric,0)::text qty,
                coalesce(nullif(h.doc->>'iWeight','')::numeric,0)::text wt,
                ${isRk ? `coalesce(nullif(h.doc->>'amount','')::numeric,0)::text` : `'0'::text`} amt,
                coalesce(e.name,'') maker
           from records_data h
           left join business_partner bp on bp.tenant_id=h.tenant_id and bp.code=btrim(h.doc->>'gysdm')
           left join employee e on e.tenant_id=h.tenant_id and e.code=btrim(h.doc->>'makePerson')
          where h.tenant_id=$1 and h.kind='${headKind}'
            ${keyword ? `and (coalesce(h.doc->>'djbh','') ilike $2 or coalesce(bp.name,'') ilike $2)` : ''}
          order by left(coalesce(h.doc->>'fsrq',''),10) desc, h.doc->>'djbh' desc
          offset $${keyword ? 3 : 2} limit $${keyword ? 4 : 3}`,
        keyword ? [tenantId, `%${keyword}%`, (page - 1) * pageSize, pageSize]
                : [tenantId, (page - 1) * pageSize, pageSize]);
      const gag = await pool.query<{ bills: string; qty: string; wt: string; amt: string; first: string; last: string }>(
        `select count(*)::text bills,
                coalesce(sum(coalesce(nullif(h.doc->>'iQuantity','')::numeric,0)),0)::text qty,
                coalesce(sum(coalesce(nullif(h.doc->>'iWeight','')::numeric,0)),0)::text wt,
                ${isRk ? `coalesce(sum(coalesce(nullif(h.doc->>'amount','')::numeric,0)),0)::text` : `'0'::text`} amt,
                coalesce(min(left(h.doc->>'fsrq',10)),'') first,
                coalesce(max(left(h.doc->>'fsrq',10)),'') last
           from records_data h where h.tenant_id=$1 and h.kind='${headKind}'
            ${keyword ? `and (coalesce(h.doc->>'djbh','') ilike $2)` : ''}`,
        keyword ? [tenantId, `%${keyword}%`] : [tenantId]);
      return {
        items: rows.rows.map((r) => ({
          billNo: r.no, supplierCode: r.sup, supplierName: r.sup_name,
          billDate: r.d, quantity: Number(r.qty), weight: Number(r.wt),
          amount: isRk ? Number(r.amt) : null, makerName: r.maker,
        })),
        total: Number(gag.rows[0]?.bills ?? 0),
        stage,
        summary: {
          bills: Number(gag.rows[0]?.bills ?? 0),
          quantity: Number(gag.rows[0]?.qty ?? 0),
          weight: Number(gag.rows[0]?.wt ?? 0),
          amountTotal: isRk ? Number(gag.rows[0]?.amt ?? 0) : null,
          billDateMin: gag.rows[0]?.first ?? '', billDateMax: gag.rows[0]?.last ?? '',
        },
        page, pageSize,
        note: isRk
          ? '委外入库（收回）：现有数据 outDoRkdCata 1,985 单。金额已全量对账（明细 数量×结算单价 = 表头 amount，逐单差 0）。'
          : '委外出库（发出）：现有数据 outDoCkdCata 1,697 单。**出库侧未做金额对账，故 amount 返回 null**，只给数量与重量，不编金额。',
      };
    }


    // 口径来源：委外入库明细 outDoRkDetails，加工费 = iQuantity × jsdj（结算单价）。
    // 已全量对账：1,985 张入库单，数量×单价合计 = 表头 amount 合计 = 9,106,795.30，逐单差额全 0。
    // 注意：这是「委外收回侧」的加工费，不含材料成本；outDoCkDetails（发出侧）不参与，避免同笔业务重复计。
    if ((str(query?.view) ?? '') === 'cost') {
      const cargs: unknown[] = [tenantId];
      let cwhere = '';
      if (keyword) { cargs.push(`%${keyword}%`); cwhere = `and coalesce(d.doc->>'cpdm','') ilike $2`; }
      const cost = await pool.query<{
        cpdm: string; gydm: string; rows: string; bills: string;
        qty: string; fee: string; price: string;
      }>(
        `select coalesce(btrim(d.doc->>'cpdm'),'') cpdm,
                coalesce(nullif(btrim(d.doc->>'gydm'),''),'') gydm,
                count(*)::text rows,
                count(distinct d.doc->>'djbh')::text bills,
                coalesce(sum(coalesce(nullif(d.doc->>'iQuantity','')::numeric,0)),0)::text qty,
                coalesce(sum(coalesce(nullif(d.doc->>'iQuantity','')::numeric,0)
                             * coalesce(nullif(d.doc->>'jsdj','')::numeric,0)),0)::text fee,
                coalesce(avg(nullif(d.doc->>'jsdj','')::numeric),0)::text price
           from records_data d
          where d.tenant_id=$1 and d.kind='legacy.full.outDoRkDetails' ${cwhere}
          group by 1,2
          order by sum(coalesce(nullif(d.doc->>'iQuantity','')::numeric,0)
                       * coalesce(nullif(d.doc->>'jsdj','')::numeric,0)) desc
          offset $${cargs.length + 1} limit $${cargs.length + 2}`,
        [...cargs, (page - 1) * pageSize, pageSize]);
      const cagg = await pool.query<{ c: string; fee: string; codes: string }>(
        // total 必须是「分组数」，不能写成 count(*)——那会数成明细行数（实测 9,063 行 vs 156 个组合）。
        `select (select count(*) from (
                  select 1 from records_data d
                   where d.tenant_id=$1 and d.kind='legacy.full.outDoRkDetails' ${cwhere}
                   group by coalesce(btrim(d.doc->>'cpdm'),''), coalesce(nullif(btrim(d.doc->>'gydm'),''),'')
                ) g)::text c,
                coalesce(sum(coalesce(nullif(d.doc->>'iQuantity','')::numeric,0)
                             * coalesce(nullif(d.doc->>'jsdj','')::numeric,0)),0)::text fee,
                count(distinct d.doc->>'cpdm')::text codes
           from records_data d
          where d.tenant_id=$1 and d.kind='legacy.full.outDoRkDetails' ${cwhere}`, cargs);
      return {
        items: cost.rows.map((r) => ({
          productCode: r.cpdm, processCode: r.gydm,
          lineCount: Number(r.rows), billCount: Number(r.bills),
          quantity: Number(r.qty), fee: Number(r.fee), avgUnitPrice: Number(r.price),
        })),
        total: Number(cagg.rows[0]?.c ?? 0),
        feeTotal: Number(cagg.rows[0]?.fee ?? 0),
        productCount: Number(cagg.rows[0]?.codes ?? 0),
        view: 'cost',
        page, pageSize,
        note: '按「产品码 + 工序码」聚合的委外加工费（来源 outDoRkDetails，加工费 = 数量 × 结算单价）。'
          + '已全量对账：1,985 张入库单数量×单价合计 9,106,795.30 与表头金额逐单差额为 0。'
          + '这是委外收回侧的加工费，不含材料成本；发出侧 outDoCkDetails 不参与，避免重复计。'
          + '工序码 gydm 对应 operation_type.code（00=铝挤、1=CNC、25=精切…）。',
      };
    }

    const args: unknown[] = [tenantId];
    let kwWhere = '';
    if (keyword) {
      args.push(`%${keyword}%`);
      kwWhere = `and (coalesce(h.doc->>'billNO','') ilike $2
                    or coalesce(h.doc->>'docBillNo','') ilike $2
                    or coalesce(bp.name,'') ilike $2)`;
    }

    // 表体先按单聚合（只取需要的派生量），再与表头 left join：
    // 用 left join 而不是 inner，是因为要保证「表头单数 = 列表条数」，缺明细的单也要显示出来。
    const DET = `
      select doc->>'billNO' bill_no,
             count(*)::text lines,
             coalesce(sum(coalesce(nullif(doc->>'Amount','')::numeric,0)),0)::text det_amt,
             coalesce(max(nullif(doc->>'tax','')),'') tax,
             coalesce(string_agg(distinct coalesce(doc->>'sourceType',''), '/' order by coalesce(doc->>'sourceType','')),'') stypes,
             count(distinct doc->>'sourceBillNo')::text src_bills
        from records_data
       where tenant_id=$1 and kind='legacy.full.outDoBillDet'
       group by doc->>'billNO'`;

    const rows = await pool.query<{
      bill_no: string; doc_no: string; bill_date: string; customer: string;
      customer_code: string; maker: string; amount: string; lines: string;
      det_amt: string; tax: string; stypes: string; src_bills: string;
    }>(
      `select coalesce(h.doc->>'billNO','') bill_no,
              coalesce(h.doc->>'docBillNo','') doc_no,
              coalesce(left(h.doc->>'billDate',10),'') bill_date,
              coalesce(bp.name,'') customer,
              coalesce(h.doc->>'billKhdm','') customer_code,
              coalesce(e.name,'') maker,
              coalesce(nullif(h.doc->>'totalAmount','')::numeric,0)::text amount,
              coalesce(dt.lines,'0') lines,
              coalesce(dt.det_amt,'0') det_amt,
              coalesce(dt.tax,'') tax,
              coalesce(dt.stypes,'') stypes,
              coalesce(dt.src_bills,'0') src_bills
         from records_data h
         left join (${DET}) dt on dt.bill_no = h.doc->>'billNO'
         left join business_partner bp on bp.tenant_id = h.tenant_id and bp.code = btrim(h.doc->>'billKhdm')
         left join employee e on e.tenant_id = h.tenant_id and e.code = btrim(h.doc->>'makePerson')
        where h.tenant_id=$1 and h.kind='legacy.full.outDoBillCata' ${kwWhere}
        order by coalesce(nullif(h.doc->>'totalAmount','')::numeric,0) desc, h.doc->>'billNO'
        offset $${args.length + 1} limit $${args.length + 2}`,
      [...args, (page - 1) * pageSize, pageSize]);

    const agg = await pool.query<{
      bills: string; rows: string; amt: string; cust: string; first: string; last: string;
    }>(
      `select count(*)::text bills,
              coalesce(sum(nullif(h.doc->>'totalAmount','')::numeric),0)::text amt,
              count(distinct h.doc->>'billKhdm')::text cust,
              coalesce(min(left(h.doc->>'billDate',10)),'') first,
              coalesce(max(left(h.doc->>'billDate',10)),'') last,
              '0'::text rows
         from records_data h
         left join business_partner bp on bp.tenant_id = h.tenant_id and bp.code = btrim(h.doc->>'billKhdm')
        where h.tenant_id=$1 and h.kind='legacy.full.outDoBillCata' ${kwWhere}`,
      args);

    const detAgg = await pool.query<{ rows: string }>(
      `select count(*)::text rows from records_data
        where tenant_id=$1 and kind='legacy.full.outDoBillDet'`, [tenantId]);

    return {
      items: rows.rows.map((r) => ({
        billNo: r.bill_no,
        externalBillNo: r.doc_no,
        billDate: r.bill_date,
        customerName: r.customer,
        customerCode: r.customer_code,
        makerName: r.maker,
        // 表头金额是权威值；detailAmount 只作核对用，页面优先显示 amount
        amount: Number(r.amount),
        detailAmount: Number(r.det_amt),
        amountMatched: Math.abs(Number(r.amount) - Number(r.det_amt)) < 0.01,
        lineCount: Number(r.lines),
        taxRate: r.tax === '' ? null : Number(r.tax),
        sourceTypes: r.stypes ? r.stypes.split('/').filter(Boolean) : [],
        sourceBillCount: Number(r.src_bills),
      })),
      total: Number(agg.rows[0]?.bills ?? 0),
      summary: {
        bills: Number(agg.rows[0]?.bills ?? 0),
        detailLines: Number(detAgg.rows[0]?.rows ?? 0),
        amountTotal: Number(agg.rows[0]?.amt ?? 0),
        customerCount: Number(agg.rows[0]?.cust ?? 0),
        billDateMin: agg.rows[0]?.first ?? '',
        billDateMax: agg.rows[0]?.last ?? '',
      },
      page, pageSize,
      note: '委外加工单 = 现有表头 outDoBillCata（1,296 张）+ 表体 outDoBillDet（6,134 行）。'
        + '金额取表头 totalAmount（单据级权威值），并附 detailAmount 供核对——两者实测逐单差额为 0。'
        + 'billNo 是现有系统业务单号，externalBillNo 是外部单据号（1,288/1,296 有值）。'
        + 'sourceType 现有数据没有字典，按原始代码返回。',
    };
  });

  return routes;
}
