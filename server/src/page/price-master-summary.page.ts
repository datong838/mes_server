/**
 * price-master-summary.page.ts —— 价格主数据口径（2026-12-10 Q27）
 *
 * 报价页此前 0 请求，报价单/价格全是视觉稿。库里真实的价格主数据：
 *   legacy.full.temp_pmPrice      3,036  产品价格
 *   legacy.full.temp_pmPricePass 15,933 审核通过价
 *   legacy.full.sailprice            74 销售价
 * **没有「客户报价单」表** —— 报价单据本身不可复原，只能作演练。
 *
 * 端点：GET page/price-master-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface PriceMasterSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PRICE_MASTER_SUMMARY_PAGES: PriceMasterSummaryRouteDef[] = [
  { path: 'page/price-master-summary', method: 'GET', kind: 'query' },
];

export function createPriceMasterSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/price-master-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<{ product: string; approved: string; sale: string }>(
      `select count(*) filter (where kind = 'legacy.full.temp_pmPrice')::text product,
              count(*) filter (where kind = 'legacy.full.temp_pmPricePass')::text approved,
              count(*) filter (where kind = 'legacy.full.sailprice')::text sale
         from records_data
        where tenant_id = $1
          and kind in ('legacy.full.temp_pmPrice','legacy.full.temp_pmPricePass','legacy.full.sailprice')`,
      [tenantId],
    );
    const x = r.rows[0];
    return {
      summary: {
        productPrice: Number(x?.product ?? 0),
        approvedPrice: Number(x?.approved ?? 0),
        salePrice: Number(x?.sale ?? 0),
      },
      note: '库里只有价格主数据（产品价 / 审核通过价 / 销售价），没有「客户报价单」表；'
        + '报价单据与其版本链无法复原，页面的报价单只能作编制演练，不得当作已发出的报价。',
    };
  });

  return routes;
}
