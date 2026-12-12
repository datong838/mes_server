/**
 * report-correction-reality.page.ts —— 报工更正域真实口径（2026-12-10 Q68 · p047）
 *
 * 为什么建：报工更正页原来写死生产单 SC-2026-026 / 6063 型材 挤压工序 一车间甲班 / 原报工 60 支 / 张师傅，
 * 默认拟更正数量 57。
 * 实测：
 *   production_report 290,635 行（报工是真的）
 *   correction_application 0 / correction_payload_revision 0 / correction_scope 0
 *   business_correction_plan 0 / report_completion_reversal 0
 * → 报工本身有 29 万条，但「更正申请 / 更正载荷 / 更正范围 / 完成反冲」一条都没有。
 *
 * 端点：GET page/report-correction-reality-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface ReportCorrectionRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const REPORT_CORRECTION_REALITY_PAGES: ReportCorrectionRealityRouteDef[] = [
  { path: 'page/report-correction-reality-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

export function createReportCorrectionRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/report-correction-reality-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from production_report where tenant_id = $1)::text                  as reports,
         (select count(*) from correction_application where tenant_id = $1)::text             as applications,
         (select count(*) from correction_payload_revision where tenant_id = $1)::text         as payloads,
         (select count(*) from correction_scope where tenant_id = $1)::text                     as scopes,
         (select count(*) from business_correction_plan where tenant_id = $1)::text             as plans,
         (select count(*) from report_completion_reversal where tenant_id = $1)::text           as reversals`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        productionReports: num(x.reports),
        correctionApplications: num(x.applications),
        payloadRevisions: num(x.payloads),
        correctionScopes: num(x.scopes),
        correctionPlans: num(x.plans),
        completionReversals: num(x.reversals),
      },
      note: '报工记录是真的（production_report 290,635 行）；但更正申请 0 条、更正载荷 0 条、更正范围 0 条、'
        + '更正计划 0 条、完工反冲 0 条 —— 一次报工更正都没有发生过。'
        + '所以页面不得展示编造的生产单号、班组、报工数量与更正差额。',
    };
  });

  return routes;
}
