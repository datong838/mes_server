/**
 * energy-summary.page.ts —— 能源计量口径（2026-12-10 Q61）
 *
 * 背景：energyJourneyVisual / meterReadingVisual 原来写死了 5 个计量点
 * （DB-2026-01A / DB-2026-02B / SB-2026-004 / QB-2026-002 / ZQ-2026-001）与具体读数。
 *
 * 真库实测：
 *   energy_meter            1（code = LEGACY_DEFAULT_energy_meter，迁移占位，不是真实表计）
 *   energy_meter_binding    0（没有任何表计绑定关系）
 *   老库 energyMeterCata / Depart / Device / Recorder 都只有 1 行 schema 探针 → 旧系统没录过抄表数据
 * → 没有任何真实计量点与读数可展示，页面只能空态 + 说明缺口。
 *
 * 端点：GET page/energy-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface EnergySummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ENERGY_SUMMARY_PAGES: EnergySummaryRouteDef[] = [
  { path: 'page/energy-summary', method: 'GET', kind: 'query' },
];

export function createEnergySummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/energy-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<{ meters: string; legacy: string; bindings: string; active: string }>(
      `select
         (select count(*) from energy_meter where tenant_id = $1)::text                          as meters,
         (select count(*) from energy_meter where tenant_id = $1
            and code like 'LEGACY%')::text                                                      as legacy,
         (select count(*) from energy_meter_binding where tenant_id = $1)::text                  as bindings,
         (select count(*) from energy_meter where tenant_id = $1
            and status = 'active' and code not like 'LEGACY%')::text                            as active`,
      [tenantId],
    );
    const x = r.rows[0];
    return {
      summary: {
        meters: Number(x?.meters ?? 0),
        legacyMeters: Number(x?.legacy ?? 0),
        bindings: Number(x?.bindings ?? 0),
        activeMeters: Number(x?.active ?? 0),
      },
      meters: [],
      note: '能源计量台账还没有建立：energy_meter 只有 1 条 LEGACY_DEFAULT 占位（不是真实表计）、'
        + 'energy_meter_binding 为 0 条，现有数据 energyMeterCata/Depart/Device/Recorder 也都只有 schema 探针。'
        + '所以没有任何真实计量点、读数或分摊可展示，页面不预置表号与用量。',
    };
  });

  return routes;
}
