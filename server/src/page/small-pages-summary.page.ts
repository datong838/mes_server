/**
 * small-pages-summary.page.ts —— 三个小页面的真实口径（2026-12-10 Q46）
 *
 *    GET page/receiving-summary    收货（ReceivingWorkspace，/page/receiving）
 *      goods_receipt 4,610 / goods_receipt_line 9,808 真；老库 clrkdml 4,610 / clrkdnr 9,808 同源
 *      material_lot 6,413（到货批次）
 *    GET page/inventory-summary    库存（InventoryWorkspace，/page/inventory）
 *      inventory_balance 1 / inventory_dimension_balance 0；material_lot 6,413；
 *      老库材料出库 clckdml 8,482、明细 clckdnr 31,814
 *    GET page/payroll-summary      工资与提成（PayrollCalculationWorkspace，/page/payroll-calculation）
 *      payroll_run 1 / payroll_line 1 / payroll_adjustment 0 / payroll_employee_statement 0；employee 4,030
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface SmallPagesRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const SMALL_PAGES_SUMMARIES: SmallPagesRouteDef[] = [
  { path: 'page/receiving-summary', method: 'GET', kind: 'query' },
  { path: 'page/inventory-summary', method: 'GET', kind: 'query' },
  { path: 'page/payroll-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createSmallPagesSummariesHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  // ── 收货 ──
  routes.set('GET page/receiving-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from goods_receipt where tenant_id = $1)::text                  as receipts,
         (select count(*) from goods_receipt_line where tenant_id = $1)::text             as receipt_lines,
         (select count(*) from material_lot where tenant_id = $1)::text                   as lots,
         (select count(*) from purchase_order where tenant_id = $1)::text                 as purchase_orders`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    return {
      summary: {
        receipts: num(x.receipts),
        receiptLines: num(x.receipt_lines),
        lots: num(x.lots),
        purchaseOrders: num(x.purchase_orders),
      },
      note: '收货单据是真的：收货单 4,610 张、明细 9,808 行、批次 6,413 个（现有数据 clrkdml / clrkdnr 同量）。'
        + '收货判定规则（让步接收、超收折扣）在新库没有独立表，本页的判定分支为办理流程演练。',
    };
  });

  // ── 库存 ──
  routes.set('GET page/inventory-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from inventory_balance where tenant_id = $1)::text               as balances,
         (select count(*) from inventory_dimension_balance where tenant_id = $1)::text     as dimension_balances,
         (select count(*) from material_lot where tenant_id = $1)::text                    as lots,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.clckdml')::text                                        as legacy_outbound_orders,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.clckdnr')::text                                        as legacy_outbound_lines`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    return {
      summary: {
        balances: num(x.balances),
        dimensionBalances: num(x.dimension_balances),
        lots: num(x.lots),
        legacyOutboundOrders: num(x.legacy_outbound_orders),
        legacyOutboundLines: num(x.legacy_outbound_lines),
      },
      note: '库存余额表几乎是空的：inventory_balance 1 行（LEGACY 占位）、inventory_dimension_balance 0 行；'
        + '但库存实物是真的：材料批次 6,413 个、现有材料出库单 8,482 张（明细 31,814 行）。'
        + '即「库存实物在、库存账没建」。本页的余料退库与库存调整均为办理流程演练。',
    };
  });

  // ── 工资与提成 ──
  routes.set('GET page/payroll-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();
    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from payroll_run where tenant_id = $1)::text                       as runs,
         (select count(*) from payroll_line where tenant_id = $1)::text                      as lines,
         (select count(*) from payroll_adjustment where tenant_id = $1)::text                 as adjustments,
         (select count(*) from payroll_employee_statement where tenant_id = $1)::text         as statements,
         (select count(*) from employee where tenant_id = $1)::text                           as employees,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'statWorkerDaily')::text                                               as labor_days`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    return {
      summary: {
        runs: num(x.runs),
        lines: num(x.lines),
        adjustments: num(x.adjustments),
        statements: num(x.statements),
        employees: num(x.employees),
        laborDays: num(x.labor_days),
      },
      note: '工资计算几乎没有数据：payroll_run 1 条（LEGACY 占位）、payroll_line 1 行、'
        + 'payroll_adjustment 0、工资单 0 份；而在册员工 4,030 人、日工时 statWorkerDaily 95,486 行 —— '
        + '工时数据海量，工资没算过。本页的工资来源、草算与提成均为办理流程演练。',
    };
  });

  return routes;
}
