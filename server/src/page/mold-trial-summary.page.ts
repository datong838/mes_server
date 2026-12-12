/**
 * mold-trial-summary.page.ts —— 模具试模/资格的真实口径（2026-12-10 Q68）
 *
 * 为什么建：/page/mold-trial 原来写死一只模具（MJ-2026-031）、试模日期 11-20、样品 12 支、
 * 试模设备 EX-01、工艺员李静 / 模具管理员张建国 / 质量员周敏、累计使用 8,000 次。
 *
 * 库里真实情况（逐表 count）：
 *   mold 10,924 副 —— 全部 status='pending_qualification'（一次资格确认都没做）
 *   mold_use 0、mold_acceptance 0、mold_life_event 0、mold_maintenance 0
 *   → 没有试模记录、没有验收记录、没有寿命事件、没有保养记录。
 *
 * 端点：GET page/mold-trial-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface MoldTrialSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MOLD_TRIAL_SUMMARY_PAGES: MoldTrialSummaryRouteDef[] = [
  { path: 'page/mold-trial-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export function createMoldTrialSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/mold-trial-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const total = await pool.query<{ c: string }>(
      `select count(*)::text c from mold where tenant_id = $1`, [tenantId]);
    const byStatus = await pool.query<{ status: string; c: string }>(
      `select coalesce(status,'(空)') status, count(*)::text c
         from mold where tenant_id = $1 group by 1 order by 2 desc`, [tenantId]);
    const evts = await pool.query<Record<string, string>>(
      `select
         (select count(*) from mold_use where tenant_id = $1)::text        as uses,
         (select count(*) from mold_acceptance where tenant_id = $1)::text as acceptances,
         (select count(*) from mold_life_event where tenant_id = $1)::text as life_events,
         (select count(*) from mold_maintenance where tenant_id = $1)::text as maintenances`,
      [tenantId]);
    const e = evts.rows[0] ?? {};

    return {
      summary: {
        molds: num(total.rows[0]?.c),
        byStatus: byStatus.rows.map((r) => ({ status: r.status, count: num(r.c) })),
        uses: num(e.uses),
        acceptances: num(e.acceptances),
        lifeEvents: num(e.life_events),
        maintenances: num(e.maintenances),
      },
      note:
        '模具主档 10,924 副是真的，但状态全部是 pending_qualification —— 一次资格确认都没办过；'
        + 'mold_use / mold_acceptance / mold_life_event / mold_maintenance 都是 0 行，'
        + '所以没有试模记录、没有验收、没有寿命事件与保养记录。本页不得展示编好的模具号、试模日期、样品数与操作人。',
    };
  });

  return routes;
}
