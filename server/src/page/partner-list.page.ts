/**
 * partner-list.page.ts —— 商业伙伴主档（新实体 business_partner，2026-12-10）
 *
 * 为什么建：客户需求页的「客户身份 / 伙伴主档」选择器此前用的是视觉稿 fixture
 * （MY-001 明远门窗有限公司、HZ-009 海泽精工有限公司），而库里 business_partner 有 648 行真数据，
 * 却没有任何端点读它 —— 页面只能编。本端点把真数据开出来。
 *
 * 数据事实（实测 2026-12-10）：
 *   · business_partner：648 行 / 648 个 code / 640 个 name（重名 8 组）
 *   · 字段：code name tax_no customer_enabled supplier_enabled subcontractor_enabled
 *           currency_code payment_terms_days status
 *   · 三用途是布尔列，不是文本角色，所以「按角色筛」用 customer_enabled 等列直接过滤
 *
 * 端点：GET page/partner-list?keyword=&role=customer|supplier|subcontractor&status=&page=&pageSize=
 *   role 缺省 = 全部；keyword 命中 code / name / tax_no
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface PartnerListRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PARTNER_LIST_PAGES: PartnerListRouteDef[] = [
  { path: 'page/partner-list', method: 'GET', kind: 'query' },
];

export function createPartnerListHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/partner-list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = (str(query?.keyword) ?? '').trim();
    const role = (str(query?.role) ?? '').trim();
    const status = (str(query?.status) ?? '').trim();
    const tenantId = currentTenantId();

    const args: unknown[] = [tenantId];
    const where: string[] = ['tenant_id = $1'];
    if (keyword) {
      args.push(`%${keyword}%`);
      where.push(`(code ilike $${args.length} or name ilike $${args.length} or coalesce(tax_no,'') ilike $${args.length})`);
    }
    if (role === 'customer') where.push('customer_enabled = true');
    else if (role === 'supplier') where.push('supplier_enabled = true');
    else if (role === 'subcontractor') where.push('subcontractor_enabled = true');
    if (status) {
      args.push(status);
      where.push(`status = $${args.length}`);
    }
    const W = where.join(' and ');

    // 全量口径：总数 + 各用途计数 + 币种分布（页面页头用，不受分页影响）
    const statR = await pool.query<{
      total: string; cust: string; sup: string; sub: string; with_tax: string; currencies: string;
    }>(
      `select count(*)::text total,
              count(*) filter (where customer_enabled)::text cust,
              count(*) filter (where supplier_enabled)::text sup,
              count(*) filter (where subcontractor_enabled)::text sub,
              count(*) filter (where coalesce(tax_no,'') <> '')::text with_tax,
              coalesce(string_agg(distinct coalesce(currency_code,''), ','), '') currencies
         from business_partner where tenant_id = $1`,
      [tenantId],
    );

    const cntR = await pool.query<{ c: string }>(
      `select count(*)::text c from business_partner where ${W}`, args);
    const rows = await pool.query<{
      code: string; name: string; tax_no: string | null; cur: string | null; pay: number | string | null;
      cust: boolean; sup: boolean; sub: boolean; st: string | null; upd: string | null;
    }>(
      `select code, name, tax_no, currency_code cur, payment_terms_days pay,
              customer_enabled cust, supplier_enabled sup, subcontractor_enabled sub,
              status st, to_char(updated_at, 'YYYY-MM-DD HH24:MI') upd
         from business_partner
        where ${W}
        order by code
        offset $${args.length + 1} limit $${args.length + 2}`,
      [...args, (page - 1) * pageSize, pageSize],
    );

    const st = statR.rows[0];
    return {
      items: rows.rows.map((r) => ({
        code: r.code,
        name: r.name,
        taxNo: r.tax_no ?? '',
        currencyCode: r.cur ?? '',
        paymentTermsDays: r.pay === null ? null : Number(r.pay),
        roles: [
          r.cust ? 'customer' : null,
          r.sup ? 'supplier' : null,
          r.sub ? 'subcontractor' : null,
        ].filter(Boolean),
        status: r.st ?? '',
        updatedAt: r.upd ?? '',
      })),
      total: Number(cntR.rows[0]?.c ?? 0),
      page, pageSize,
      summary: {
        total: Number(st?.total ?? 0),
        customer: Number(st?.cust ?? 0),
        supplier: Number(st?.sup ?? 0),
        subcontractor: Number(st?.sub ?? 0),
        withTaxNo: Number(st?.with_tax ?? 0),
        currencies: (st?.currencies ?? '').split(',').filter(Boolean),
      },
      filters: { keyword: keyword || null, role: role || null, status: status || null },
      note: '商业伙伴主档（本系统记录 business_partner）。三用途是布尔列：customer_enabled / supplier_enabled / subcontractor_enabled。'
        + '现有数据 khddnr 订单行快照没有客户码（khdm 全空），本主档不与订单行自动关联，页面不得按客户维度硬接。',
    };
  });

  return routes;
}
