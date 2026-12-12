/**
 * cost-comparison-reality.page.ts —— 成本草算对比页的真数底（2026-12-10 Q68）
 *
 * 页面 /page/cost-comparison 原来写死四项费用对比：材料 8,000→8,500、人工 3,000→3,000、能源 2,000→2,200、
 * 制造 1,300→1,450，加单号 LL-2026-0312 / BG-2026-0451 / NY-2026-0022 / FY-2026-0187、责任岗罗敏/何芮/韩斌、
 * 生产单 SC-2026-0261 与「本期草算第 3 版」。
 *
 * 实测（2026-12-10）：
 *   · cost_calculation 0 / cost_calculation_context 0 / cost_publication_event 0 / cost_source_allocation 0
 *     → 一次成本草算都没有，所以没有参考方案与差额可算
 *   · 唯一真实的成本材料是盘点明细（旧口径）：2024-08 2,121 行 ¥10,458.66、2024-07 1,073 行 ¥12,055.14
 *   · 人工/能源在老库没有单价来源（produceWorkers 只有工时、无能源单价表）→ 不能折算金额
 *
 * 端点：GET page/cost-comparison-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface CostComparisonRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const COST_COMPARISON_PAGES: CostComparisonRouteDef[] = [
  { path: 'page/cost-comparison-reality', method: 'GET', kind: 'query' },
];

export function createCostComparisonHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/cost-comparison-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from cost_calculation where tenant_id=$1) calculations,
         (select count(*)::int from cost_calculation_context where tenant_id=$1) contexts,
         (select count(*)::int from cost_publication_event where tenant_id=$1) publications,
         (select count(*)::int from cost_source_allocation where tenant_id=$1) allocations`,
      [tenantId],
    );

    // 盘点明细期间（真实成本材料）
    const periods = await pool.query(
      `select coalesce(doc->>'kjqj','') period,
              count(*)::int lines,
              coalesce(round(sum(coalesce(nullif(doc->>'price','')::numeric,0)
                                * coalesce(nullif(doc->>'hssl','')::numeric,0))*100),0)::text cents
         from records_data
        where tenant_id=$1 and kind='legacy.full.clpdbnr'
          and coalesce(doc->>'kjqj','') <> ''
        group by 1
        order by 1 desc
        limit 4`,
      [tenantId],
    );

    const c = counts.rows[0] ?? {};
    return {
      summary: {
        calculations: num(c.calculations, 0),
        contexts: num(c.contexts, 0),
        publications: num(c.publications, 0),
        allocations: num(c.allocations, 0),
      },
      periods: periods.rows.map((r) => ({
        period: r.period,
        lines: num(r.lines, 0),
        cents: String(r.cents ?? '0'),
      })),
    };
  });

  return routes;
}
