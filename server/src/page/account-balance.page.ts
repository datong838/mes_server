/**
 * account-balance.page.ts —— 客户往来余额台账（老库 temp_yfkqc，2026-12-10）
 *
 * 为什么建：这是全库唯一「字段齐全的真实余额台账」，此前无任何端点读它。
 *
 * 数据事实（实测）：
 *   · 844 行 / 136 个客户 / 余额合计 63,731,775.92
 *   · blanceAmount（余额）/ fpAmount（发票金额）/ payAmount（付款金额）三字段 100% 填充
 *   · 方向 direction 四种取值：贷 614 笔 6,810.03 万 / 平 166 笔 1,000.40 /
 *     借 49 笔 -354.88 万 / 空 15 笔 -82.08 万
 *   · 日期 2024-12-23 ~ 2025-09-09；客户码 136/136 可关联 business_partner
 *
 * 与 yfkqcye 的口径差异（重要，别混用）：
 *   · `yfkqcye` 只有 90 行 / 90 客户，账面余额 933.09 万，但 **wjsye（未结算余额）90 行全 0、ykpje 全空**
 *     → 基于它算「调整额 = 未结算 - (账面 - 已付)」得到的是废数
 *   · `temp_yfkqc` 是本文件使用的真台账：844 行、三金额字段全填充
 *
 * 端点：GET page/account-balance?keyword=&direction=&view=summary|detail&page=&pageSize=
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface AccountBalanceRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ACCOUNT_BALANCE_PAGES: AccountBalanceRouteDef[] = [
  { path: 'page/account-balance', method: 'GET', kind: 'query' },
];

const KIND = 'legacy.full.temp_yfkqc';

export function createAccountBalanceHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/account-balance', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = (str(query?.keyword) ?? '').trim();
    const view = (str(query?.view) ?? 'summary') as string;
    const dir = (str(query?.direction) ?? '').trim();
    const tenantId = currentTenantId();

    const args: unknown[] = [tenantId];
    const where: string[] = [`d.tenant_id=$1`, `d.kind='${KIND}'`];
    if (keyword) { args.push(`%${keyword}%`); where.push(`(coalesce(d.doc->>'khdm','') ilike $${args.length} or coalesce(bp.name,'') ilike $${args.length})`); }
    if (dir) { args.push(dir); where.push(`coalesce(d.doc->>'direction','') = $${args.length}`); }
    const W = where.join(' and ');

    // 明细视图：单据级（844 行本身就是单据级）
    if (view === 'detail') {
      const rows = await pool.query<{
        bill_no: string; kh: string; nm: string; bal: string; fp: string; pay: string;
        dir: string; jsfs: string; d: string; note: string;
      }>(
        `select coalesce(d.doc->>'billNo','') bill_no,
                coalesce(btrim(d.doc->>'khdm'),'') kh,
                coalesce(bp.name,'') nm,
                coalesce(nullif(d.doc->>'blanceAmount','')::numeric,0)::text bal,
                coalesce(nullif(d.doc->>'fpAmount','')::numeric,0)::text fp,
                coalesce(nullif(d.doc->>'payAmount','')::numeric,0)::text pay,
                coalesce(d.doc->>'direction','') dir,
                coalesce(d.doc->>'jsfs','') jsfs,
                coalesce(left(d.doc->>'fsrq',10),'') d,
                coalesce(d.doc->>'bz','') note
           from records_data d
           left join business_partner bp on bp.tenant_id=d.tenant_id and bp.code=btrim(d.doc->>'khdm')
          where ${W}
          order by coalesce(nullif(d.doc->>'blanceAmount','')::numeric,0) desc, d.doc->>'billNo'
          offset $${args.length + 1} limit $${args.length + 2}`,
        [...args, (page - 1) * pageSize, pageSize]);
      const cnt = await pool.query<{ c: string }>(
        `select count(*)::text c from records_data d
           left join business_partner bp on bp.tenant_id=d.tenant_id and bp.code=btrim(d.doc->>'khdm')
          where ${W}`, args);
      return {
        items: rows.rows.map((r) => ({
          billNo: r.bill_no, customerCode: r.kh, customerName: r.nm,
          balance: Number(r.bal), invoiceAmount: Number(r.fp), paidAmount: Number(r.pay),
          direction: r.dir, settleMethod: r.jsfs, billDate: r.d, note: r.note,
        })),
        total: Number(cnt.rows[0]?.c ?? 0), view: 'detail', page, pageSize,
        note: '往来余额明细（现有数据 temp_yfkqc，单据级）。direction 为现有数据原始方向：贷/借/平。'
          + '这是全库唯一三金额字段（余额/开票/付款）均 100% 填充的余额台账。',
      };
    }

    // 汇总视图（默认）：按客户聚合
    const rows = await pool.query<{
      kh: string; nm: string; bills: string; bal: string; fp: string; pay: string;
      dirs: string; first: string; last: string;
    }>(
      `select coalesce(btrim(d.doc->>'khdm'),'') kh,
              coalesce(max(bp.name),'') nm,
              count(*)::text bills,
              coalesce(sum(coalesce(nullif(d.doc->>'blanceAmount','')::numeric,0)),0)::text bal,
              coalesce(sum(coalesce(nullif(d.doc->>'fpAmount','')::numeric,0)),0)::text fp,
              coalesce(sum(coalesce(nullif(d.doc->>'payAmount','')::numeric,0)),0)::text pay,
              coalesce(string_agg(distinct coalesce(d.doc->>'direction',''),'/' order by coalesce(d.doc->>'direction','')),'') dirs,
              coalesce(min(left(d.doc->>'fsrq',10)),'') first,
              coalesce(max(left(d.doc->>'fsrq',10)),'') last
         from records_data d
         left join business_partner bp on bp.tenant_id=d.tenant_id and bp.code=btrim(d.doc->>'khdm')
        where ${W}
        group by 1
        order by sum(coalesce(nullif(d.doc->>'blanceAmount','')::numeric,0)) desc
        offset $${args.length + 1} limit $${args.length + 2}`,
      [...args, (page - 1) * pageSize, pageSize]);

    const agg = await pool.query<{ cust: string; bal: string; fp: string; pay: string; bills: string }>(
      `select count(distinct d.doc->>'khdm')::text cust,
              coalesce(sum(coalesce(nullif(d.doc->>'blanceAmount','')::numeric,0)),0)::text bal,
              coalesce(sum(coalesce(nullif(d.doc->>'fpAmount','')::numeric,0)),0)::text fp,
              coalesce(sum(coalesce(nullif(d.doc->>'payAmount','')::numeric,0)),0)::text pay,
              count(*)::text bills
         from records_data d
         left join business_partner bp on bp.tenant_id=d.tenant_id and bp.code=btrim(d.doc->>'khdm')
        where ${W}`, args);

    const byDir = await pool.query<{ dir: string; n: string; bal: string }>(
      `select coalesce(d.doc->>'direction','（空）') dir, count(*)::text n,
              coalesce(sum(coalesce(nullif(d.doc->>'blanceAmount','')::numeric,0)),0)::text bal
         from records_data d
        where d.tenant_id=$1 and d.kind='${KIND}'
        group by 1 order by 3 desc`, [tenantId]);

    return {
      items: rows.rows.map((r) => ({
        customerCode: r.kh, customerName: r.nm,
        billCount: Number(r.bills),
        balance: Number(r.bal), invoiceAmount: Number(r.fp), paidAmount: Number(r.pay),
        directions: r.dirs ? r.dirs.split('/').filter(Boolean) : [],
        firstDate: r.first, lastDate: r.last,
      })),
      total: Number(agg.rows[0]?.cust ?? 0),
      summary: {
        customers: Number(agg.rows[0]?.cust ?? 0),
        bills: Number(agg.rows[0]?.bills ?? 0),
        balanceTotal: Number(agg.rows[0]?.bal ?? 0),
        invoiceTotal: Number(agg.rows[0]?.fp ?? 0),
        paidTotal: Number(agg.rows[0]?.pay ?? 0),
        byDirection: byDir.rows.map((x) => ({ direction: x.dir, count: Number(x.n), balance: Number(x.bal) })),
      },
      view: 'summary', page, pageSize,
      note: '客户往来余额（现有数据 temp_yfkqc，844 行 / 136 客户 / 余额 6,373.18 万）。'
        + 'direction 是原库方向（贷=客户欠款为主、借=我方多收、平=已平衡），不做正负号改写。'
        + '注意：另一张 yfkqcye（90 行）的 wjsye 未结算余额全为 0，不能用来算调整额；本端点不用它。',
    };
  });

  return routes;
}
