/**
 * customer-partners.page.ts —— 客户主数据列表（新表 business_partner，2026-12-10 Q68 · p043）
 *
 * 为什么建：报价「选择客户」页原来摆 3 个编造客户（KH-2026-001~003 + 林女士/周先生/陈女士），
 * 而库里客户主数据是真的：business_partner 648 行，其中 customer_enabled = true 共 34 行。
 * 老库没有客户名称（khddml 只有 khdm 编码），名称只在 business_partner.name 里。
 *
 * 端点：GET page/customer-partners?keyword=&page=&pageSize=
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface CustomerPartnersRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const CUSTOMER_PARTNERS_PAGES: CustomerPartnersRouteDef[] = [
  { path: 'page/customer-partners', method: 'GET', kind: 'query' },
];

export function createCustomerPartnersHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/customer-partners', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    const keyword = (str(query?.keyword) ?? '').trim();
    const tenantId = currentTenantId();

    const args: unknown[] = [tenantId];
    let kwSql = '';
    if (keyword) {
      args.push(`%${keyword}%`);
      kwSql = ` and (bp.code ilike $${args.length} or bp.name ilike $${args.length})`;
    }

    const cnt = await pool.query<{ c: string }>(
      `select count(*)::text c from business_partner bp
        where bp.tenant_id = $1 and bp.customer_enabled = true ${kwSql}`,
      args,
    );

    const listArgs = [...args, pageSize, (page - 1) * pageSize];
    const rows = await pool.query<{
      code: string; name: string; tax_no: string; currency: string; terms: string; status: string; since: string;
    }>(
      `select bp.code, bp.name, coalesce(bp.tax_no,'') tax_no, coalesce(bp.currency_code,'') currency,
              coalesce(bp.payment_terms_days::text,'') terms, coalesce(bp.status,'') status,
              to_char(bp.created_at,'YYYY-MM-DD') since
         from business_partner bp
        where bp.tenant_id = $1 and bp.customer_enabled = true ${kwSql}
        order by bp.code
        limit $${listArgs.length - 1} offset $${listArgs.length}`,
      listArgs,
    );

    return {
      items: rows.rows.map((x) => ({
        code: x.code ?? '',
        name: x.name ?? '',
        taxNo: x.tax_no ?? '',
        currency: x.currency ?? '',
        paymentTermsDays: x.terms === '' ? null : Number(x.terms),
        status: x.status ?? '',
        since: x.since ?? '',
      })),
      total: num(cnt.rows[0]?.c, 0),
      page,
      pageSize,
      note: '客户来自新表 business_partner（customer_enabled = true，实测 34 家）；'
        + '现有数据只有客户编码（khddml.khdm），没有客户名称，名称只在这里。'
        + '联系人与合作状态现有数据没有字段，本端点不给，页面也不编。',
    };
  });

  return routes;
}
