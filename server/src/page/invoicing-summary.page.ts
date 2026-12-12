/**
 * invoicing-summary.page.ts —— 税票登记与期间审核真实口径（2026-12-10 Q43）
 *
 * 开票页（税票登记 / 期间审核 / 有限重开，路由 /page/invoicing）0 请求：
 * 税票、覆盖控制与期间审核回执来自 InvoicePeriodPanel.tsx / InvoiceUI.tsx / InvoicingWorkspace.tsx
 * 的演练编号（5 处 DEMO-）。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   全 0：ai_invoice_line、ai_invoice_official_line、ai_invoice_coverage_control、ai_invoice_coverage_revision
 *   期间侧：accounting_period 1（LEGACY 兜底）、period_close_run 0、period_reopen_grant 0
 *   老库：sailBillDet 102,699（销售账单明细，开票的依据来源）
 *   → **没有一张税票落库**：账单明细 10 万行在，税票 0 张。
 *
 * 端点：GET page/invoicing-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface InvoicingSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const INVOICING_SUMMARY_PAGES: InvoicingSummaryRouteDef[] = [
  { path: 'page/invoicing-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createInvoicingSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/invoicing-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from ai_invoice_line where tenant_id = $1)::text                  as invoice_lines,
         (select count(*) from ai_invoice_official_line where tenant_id = $1)::text         as official_lines,
         (select count(*) from ai_invoice_coverage_control where tenant_id = $1)::text      as coverage_controls,
         (select count(*) from ai_invoice_coverage_revision where tenant_id = $1)::text     as coverage_revisions,
         (select count(*) from accounting_period where tenant_id = $1)::text                as periods,
         (select count(*) from period_close_run where tenant_id = $1)::text                 as close_runs,
         (select count(*) from period_reopen_grant where tenant_id = $1)::text              as reopen_grants,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.sailBillDet')::text                                     as bill_lines`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};

    return {
      summary: {
        invoiceLines: num(x.invoice_lines),
        officialLines: num(x.official_lines),
        coverageControls: num(x.coverage_controls),
        coverageRevisions: num(x.coverage_revisions),
        periods: num(x.periods),
        closeRuns: num(x.close_runs),
        reopenGrants: num(x.reopen_grants),
        billLines: num(x.bill_lines),
      },
      note: '税票一张都没有落库：ai_invoice_line、ai_invoice_official_line、ai_invoice_coverage_control、'
        + 'ai_invoice_coverage_revision 全部 0 行；期间侧也没有关账（period_close_run 0）与重开许可（0）。'
        + '可开票的依据是真的：销售账单明细 102,699 行、会计期间 1 条（LEGACY 兜底）。'
        + '本页的税票登记、期间审核与有限重开均为办理流程演练。',
    };
  });

  return routes;
}
