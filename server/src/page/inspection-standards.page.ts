/**
 * inspection-standards.page.ts —— 检验标准（只读现状）（2026-12-09）
 *
 * 前端页面：/page/inspection-standards（inspectionStandards/InspectionStandardsRoot.tsx）
 *
 * 老库实况（已核实）：
 *   · legacy.full.qaItemType 7 行 = 检验项类型（化学成分 / 外观质量 / 机械性能…），有数据；
 *   · legacy.schema.qaItem、legacy.schema.qaItemRecorder 各只有 1 行「表结构」记录，
 *     **没有一条检验项/检验记录数据** —— 所以本端点只返回 7 个检验项类型，
 *     standards 恒为空数组，并在 note 里说明原因，不造标准行。
 *
 * 端点：GET page/inspectionStandards
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface InspectionStandardsRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const INSPECTION_STANDARDS_PAGES: InspectionStandardsRouteDef[] = [
  { path: 'page/inspectionStandards', method: 'GET', kind: 'query' },
];

export function createInspectionStandardsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/inspectionStandards', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const types = await pool.query<{ id: string; name: string; hv: string }>(
      `select coalesce(doc->>'itemTypeId','') id,
              coalesce(doc->>'itemTypeName','') name,
              coalesce(doc->>'hvType','') hv
         from records_data
        where tenant_id=$1 and kind='legacy.full.qaItemType'
        order by (coalesce(nullif(doc->>'itemTypeId','')::int, 0))`, [tenantId]);

    // 检验项/检验记录是否真的没有数据 —— 这里如实统计，不靠印象
    const cnt = await pool.query<{ items: string; recs: string }>(
      `select (select count(*) from records_data where tenant_id=$1 and kind='legacy.schema.qaItem')::text items,
              (select count(*) from records_data where tenant_id=$1 and kind='legacy.schema.qaItemRecorder')::text recs`,
      [tenantId]);

    return {
      itemTypes: types.rows.map((r) => ({ itemTypeId: r.id, itemTypeName: r.name, hvType: r.hv })),
      totalItemTypes: types.rows.length,
      standards: [],
      totalStandards: 0,
      sourceCounts: { qaItem: Number(cnt.rows[0]?.items ?? 0), qaItemRecorder: Number(cnt.rows[0]?.recs ?? 0) },
      note: '现有数据只有 7 个检验项类型（化学成分/外观质量/机械性能等）；检验项与检验记录表只有表结构记录、没有任何数据，'
        + '所以标准清单为空。这里不生成示意标准，编制标准请在前端工作区按固定方法流程办理。',
    };
  });

  return routes;
}
