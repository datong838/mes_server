/**
 * inspection-samples-reality.page.ts —— 检验样品测量页的真数底（2026-12-10 Q68）
 *
 * 页面 /page/inspection-samples 原来写死：来料检验单 JY-2026-036、收货批次 SH-2026-036、物料 6063 铝棒、
 * 供应商华源材料、样品 YP-01～03（600.2 mm / 40.02 mm 等实测值）、检验员李岚、质量负责人陈工。
 *
 * 实测（2026-12-10）：
 *   · quality_sampling_collection / _amendment / _control / _resolution、quality_sampling_requirement、
 *     quality_sampling_method_* 全 0 行 → 抽样与测量方法一次都没建过
 *   · quality_observation 0 / quality_measurement_attempt 0 → 没有任何单件测量原值
 *   · 可核对真资料：goods_receipt 4,610 张收货单、material_lot 6,413 批、quality_characteristic 1 行
 *
 * 端点：GET page/inspection-samples-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface InspectionSamplesRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const INSPECTION_SAMPLES_PAGES: InspectionSamplesRouteDef[] = [
  { path: 'page/inspection-samples-reality', method: 'GET', kind: 'query' },
];

export function createInspectionSamplesHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/inspection-samples-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query(
      `select
         (select count(*)::int from quality_sampling_collection where tenant_id=$1) collections,
         (select count(*)::int from quality_sampling_requirement where tenant_id=$1) requirements,
         (select count(*)::int from quality_observation where tenant_id=$1) observations,
         (select count(*)::int from quality_measurement_attempt where tenant_id=$1) attempts,
         (select count(*)::int from quality_characteristic where tenant_id=$1) characteristics,
         -- F15（2026-12-12）：补上检验单/检验结果的真数。实测 inspection 1 行是 LEGACY 迁移锚点，
         -- inspection_result 0 行；锚点在 inspection_no（不是 id，id 是 uuid），实测该行 inspection_no=LEGACY_DEFAULT_inspection。
         -- 页面必须按真数说话，不再写死「0 张 / 0 条」。
         (select count(*)::int from inspection where tenant_id=$1) inspections,
         (select count(*)::int from inspection_result where tenant_id=$1) inspectionResults,
         (select count(*)::int from inspection where tenant_id=$1
            and inspection_no not like 'LEGACY!_DEFAULT%' escape '!') inspectionsReal,
         (select count(*)::int from goods_receipt where tenant_id=$1) receipts,
         (select count(*)::int from material_lot where tenant_id=$1) lots`,
      [tenantId],
    );
    const s = r.rows[0] ?? {};
    return {
      summary: {
        collections: num(s.collections, 0),
        requirements: num(s.requirements, 0),
        observations: num(s.observations, 0),
        attempts: num(s.attempts, 0),
        characteristics: num(s.characteristics, 0),
        inspections: num(s.inspections, 0),
        inspectionResults: num(s.inspectionResults, 0),
        inspectionsReal: num(s.inspectionsReal, 0),
        receipts: num(s.receipts, 0),
        lots: num(s.lots, 0),
      },
    };
  });

  return routes;
}
