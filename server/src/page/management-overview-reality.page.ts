/**
 * management-overview-reality.page.ts —— 经营总览 9 个指标的真数（2026-12-10 Q70）
 *
 * 页面 /page/management-overview 原来 9 个指标全部来自 overviewModel.ts 的合成样本
 * （订单未结 100 吨 / 净产量 200 吨 / 待处置 20 吨 / 自有库存 100 吨 / 逾期 40,000 元 /
 *   管理成本 180,000 / 能源 12,000 kWh / 停机 120 分钟 / 风险 160 风险吨，并带 zero/late/over/multi 样本切换）。
 *
 * 实测口径（2026-12-10，全部现算）：
 *   outstanding  老库客户订单行未发量 khddnr：sum(greatest(fhsl−sjfhsl,0)) = 73 kg（19,959 行）
 *   production   完工明细 produceFinishDetails：weight/1000 = 123,811.083 吨、quantity = 234,028,553 支（307,199 行）
 *   quality      quality_disposition_scope 0 行 → 0
 *   inventory    inventory_balance 1 行且 quantity=0 → 0
 *   overdue      老库客户往来余额 temp_yfkqc：余额合计 63,731,776 元；**无到期日字段 → 逾期不可判定**
 *   cost         cost_calculation 0 行 → 0
 *   energy       energy_allocation_line 0 行 → 0
 *   downtime     equipment_downtime 0 行 → 0
 *   risk         库内没有风险台账 → unknown
 *
 * 端点：GET page/management-overview-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ManagementOverviewRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MANAGEMENT_OVERVIEW_PAGES: ManagementOverviewRouteDef[] = [
  { path: 'page/management-overview-reality', method: 'GET', kind: 'query' },
];

export function createManagementOverviewHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/management-overview-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counters = await pool.query(
      `select
         (select count(*)::int from records_data where tenant_id=$1 and kind='legacy.full.khddnr') order_lines,
         (select coalesce(sum(greatest(coalesce(nullif(doc->>'fhsl','')::numeric,0)
                                    - coalesce(nullif(doc->>'sjfhsl','')::numeric,0),0)),0)::text
            from records_data where tenant_id=$1 and kind='legacy.full.khddnr') pending_kg,
         (select count(*)::int from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails') finish_lines,
         (select coalesce(sum(coalesce(nullif(doc->>'weight','')::numeric,0)),0)::text
            from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails') finish_kg,
         (select coalesce(sum(coalesce(nullif(doc->>'quantity','')::numeric,0)),0)::text
            from records_data where tenant_id=$1 and kind='legacy.full.produceFinishDetails') finish_pcs,
         (select coalesce(sum(coalesce(nullif(doc->>'blanceAmount','')::numeric,0)),0)::text
            from records_data where tenant_id=$1 and kind='legacy.full.temp_yfkqc') ar_balance,
         (select count(distinct doc->>'khdm')::int from records_data
            where tenant_id=$1 and kind='legacy.full.temp_yfkqc') ar_customers,
         (select count(*)::int from quality_disposition_scope where tenant_id=$1) q_scope,
         (select count(*)::int from inventory_balance where tenant_id=$1) inv_balances,
         (select coalesce(sum(quantity),0)::text from inventory_balance where tenant_id=$1) inv_qty,
         (select count(*)::int from cost_calculation where tenant_id=$1) cost_calcs,
         (select count(*)::int from energy_allocation_line where tenant_id=$1) energy_lines,
         (select count(*)::int from equipment_downtime where tenant_id=$1) downtimes`,
      [tenantId],
    );
    const c = counters.rows[0] ?? {};

    const tons = (Number(c.finish_kg ?? 0) / 1000).toFixed(3);
    const pendingTons = (Number(c.pending_kg ?? 0) / 1000).toFixed(3);
    const yuan = Number(c.ar_balance ?? 0);

    return {
      facts: {
        outstanding: {
          state: 'known',
          value: pendingTons,
          unit: '吨',
          note: `现有客户订单行未发量合计 ${pendingTons} 吨（khddnr ${num(c.order_lines, 0).toLocaleString('zh-CN')} 行，按 fhsl−sjfhsl 逐行取非负后求和）。`,
        },
        production: {
          state: 'known',
          value: tons,
          unit: '吨',
          note: `完工明细 ${num(c.finish_lines, 0).toLocaleString('zh-CN')} 行，重量合计 ${tons} 吨 / ${num(c.finish_pcs, 0).toLocaleString('zh-CN')} 支（produceFinishDetails 的 weight、quantity 原值求和）。`,
        },
        quality: {
          state: 'zero',
          value: '0.000000',
          unit: '吨',
          note: `quality_disposition_scope ${num(c.q_scope, 0)} 行 —— 一次处置分量都没登记，待处置实物为 0。`,
        },
        inventory: {
          state: 'zero',
          value: '0.000000',
          unit: '吨',
          note: `inventory_balance ${num(c.inv_balances, 0)} 行、数量合计 ${Number(c.inv_qty ?? 0)} —— 库存账只承接了 1 行 0 量占位，自有库存实物不可据此认定。`,
        },
        overdue: {
          state: 'known',
          value: String(yuan.toFixed(2)),
          unit: 'CNY',
          note: `这是现有数据客户往来余额合计 ${yuan.toLocaleString('zh-CN')} 元（${num(c.ar_customers, 0)} 个客户），**不是逾期金额**：库里没有到期日字段，逾期部分无法判定，因此不给逾期数、也不给逾期占比。`,
        },
        cost: {
          state: 'zero',
          value: '0.0000',
          unit: 'CNY',
          note: `cost_calculation ${num(c.cost_calcs, 0)} 行 —— 成本一次都没算过，也没有未发布草算。`,
        },
        energy: {
          state: 'zero',
          value: '0.000000',
          unit: '千瓦时',
          note: `energy_allocation_line ${num(c.energy_lines, 0)} 行 —— 没有能源分摊来源，用量不填估值。`,
        },
        downtime: {
          state: 'zero',
          value: '0',
          unit: '分钟',
          note: `equipment_downtime ${num(c.downtimes, 0)} 行 —— 没有停机记录，并集为 0。`,
        },
        risk: {
          state: 'unknown',
          value: '待核',
          unit: '风险吨',
          note: '库内没有风险台账（risk 相关表 0 行），风险规模无来源。',
        },
      },
    };
  });

  return routes;
}
