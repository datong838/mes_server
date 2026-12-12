/**
 * cost-monthly.page.ts —— 成本月度汇总（2026-12-08，数据契约卡 06）
 *
 * 页面需要：成本项明细、产出（吨）、主料投入（吨）、单耗、占比。
 * 库内真实可得性（实测，见 `表可用性总览.md`）：
 *   · 工时：`statWorkerMonthly` 4,577 行（month / workerCode / totalMinutes / activeDays / efficiencyScore）→ A
 *   · 主料投入：`legacy.full.clckdnr` 按单位聚合（单位从 `pubclxx.jldw` 取）→ A
 *   · 完工产出：`legacy.full.produceFinishDetails` 按期间聚合 → A（单位与投入一致才可算单耗）
 *   · 成本金额：**只有材料成本部分期有源**（`costHistory` 口径：盘点明细 price×hssl，实测仅 202407/202408）；
 *     其余科目（人工成本/制造费用/委外加工费）库内**无成本核算结果表** → C 档，不得造数
 *
 * 端点：GET page/cost-monthly?period=YYYY-MM
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface CostMonthlyRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const COST_MONTHLY_PAGES: CostMonthlyRouteDef[] = [
  { path: 'page/cost-monthly', method: 'GET', kind: 'query' },
];

const round2 = (x: number): number => Math.round(x * 100) / 100;

export function createCostMonthlyHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/cost-monthly', async (input) => {
    const { query } = asPageInput(input);
    const period = str(query?.period) || '';
    const tenantId = currentTenantId();

    // 1) 工时（规范化表，非 legacy）
    const labor = await pool.query<{ n: string; minutes: string; days: string; workers: string }>(
      `select count(*)::text n,
              coalesce(sum(total_minutes),0)::text minutes,
              coalesce(sum(active_days),0)::text days,
              count(distinct worker_code)::text workers
         from (
           select (doc->>'workerCode') worker_code,
                  coalesce(nullif(doc->>'totalMinutes','')::numeric,0) total_minutes,
                  coalesce(nullif(doc->>'activeDays','')::numeric,0) active_days
             from records_data
            where tenant_id = $1::uuid and kind = 'statWorkerMonthly'
              and ($2 = '' or doc->>'month' = $2)
         ) t`,
      [tenantId, period],
    );

    // 2) 主料投入（clckdnr 按单位聚合；单位来自 pubclxx）
    const input_ = await pool.query<{ uom: string; qty: string }>(
      `with unit as (
         select doc->>'cldm' cldm, nullif(doc->>'jldw','') jldw
           from records_data where tenant_id = $1::uuid and kind = 'legacy.full.pubclxx'
       )
       select coalesce(u.jldw,'(单位未知)') uom,
              coalesce(sum(nullif(d.doc->>'sl','')::numeric),0)::text qty
         from records_data d
         left join unit u on u.cldm = d.doc->>'cldm'
        where d.tenant_id = $1::uuid and d.kind = 'legacy.full.clckdnr'
          and ($2 = '' or coalesce(d.doc->>'lysj','') like $2 || '%')
        group by 1 order by 2 desc`,
      [tenantId, period],
    );

    // 3) 完工产出（produceFinishDetails 按期间）
    const output = await pool.query<{ uom: string; qty: string }>(
      `select '(未换算)' uom,
              coalesce(sum(nullif(doc->>'quantity','')::numeric),0)::text qty
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.produceFinishDetails'
          and ($2 = '' or coalesce(doc->>'finishDate','') like $2 || '%')
        group by 1`,
      [tenantId, period],
    );

    // 4) 成本项：材料成本按 costHistory 口径（盘点明细 price×hssl），仅部分期有数据
    const material = await pool.query<{ amt: string }>(
      `select coalesce(sum(
                coalesce(nullif(doc->>'price','')::numeric,0) *
                coalesce(nullif(doc->>'hssl','')::numeric,0)
              ),0)::text amt
         from records_data
        where tenant_id = $1::uuid and kind = 'legacy.full.clpdbnr'
          and ($2 = '' or coalesce(doc->>'kjqj','') = replace($2,'-',''))`,
      [tenantId, period],
    );
    const materialAmt = Number(material.rows[0]?.amt ?? 0);

    const inputUnits = input_.rows.map((x) => ({ uom: x.uom, qty: round2(Number(x.qty)) }));
    const outputUnits = output.rows.map((x) => ({ uom: x.uom, qty: round2(Number(x.qty)) }));

    // 单耗只在「投入与产出的主单位相同」时才有意义；此处只给候选，由前端判断
    const mainInput = inputUnits[0] ?? null;
    const mainOutput = outputUnits[0] ?? null;
    const comparable = !!mainInput && !!mainOutput && mainInput.uom === mainOutput.uom;

    return {
      period: period || null,
      labor: {
        records: Number(labor.rows[0]?.n ?? 0),
        totalMinutes: round2(Number(labor.rows[0]?.minutes ?? 0)),
        activeDays: round2(Number(labor.rows[0]?.days ?? 0)),
        workers: Number(labor.rows[0]?.workers ?? 0),
        source: 'statWorkerMonthly',
      },
      inputUnits,
      outputUnits,
      unitConsumption: comparable
        ? { value: round2(mainInput!.qty / mainOutput!.qty), uom: `${mainInput!.uom}/${mainOutput!.uom}` }
        : null,
      unitConsumptionNote: comparable
        ? null
        : '投入与产出主单位不一致或缺失，单耗不可比（禁止跨单位相除）',
      outputNote: '完工产出取 produceFinishDetails.quantity，源表无统一单位字段，未做单位换算；如需吨位须用 weight 字段另行确认口径',
      costItems: materialAmt > 0
        ? [{ key: 'material', name: '材料成本', category: '材料成本', amount: round2(materialAmt), currency: 'CNY', source: 'clpdbnr.price×hssl' }]
        : [],
      costItemsNote: materialAmt > 0
        ? '材料成本来自盘点明细；人工成本/制造费用/委外加工费库内无成本核算结果表，本页不提供'
        : '本期无材料成本数据（源仅部分期间有盘点明细）；其余成本科目库内无核算结果表',
    };
  });

  return routes;
}
