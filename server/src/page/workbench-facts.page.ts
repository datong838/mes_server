/**
 * workbench-facts.page.ts —— 全站写死业务数字的唯一真值源（2026-12-13 P10/F33）
 *
 * 背景：router 导航备注与各页统计卡在 2026-12-03/04 挂载时把当时调研快照数直接誊进文案
 * （git blame：router 42b15c17 / shipping e96b213）。数字与库一致是「暂时」，补迁/治理一跑就过期
 * （P9 session-preview 3,460 翻车实例）。本端点把这些数字全部改为现算，前端唯一消费点。
 *
 *   GET page/workbench-facts
 *     返回 facts: { key: number } + 每键 note（口径一句话）。
 *     键命名与消费处一一对应，前端不得自行 fallback 静态值——取不到就显示「—」。
 *
 * 口径（全部 records_data 老库快照 / 常规表，2026-12-13 实测）：
 *   purchaseArrivals   4,069  cljhcgdml（采购到货跟进导航）
 *   cashFlowDocs       1,601  hkhl（资金收付/流水审批导航）
 *   kbDocs                22   docFileDetails（知识文档清单导航）
 *   operators           435    user_account（用户与权限浏览导航）
 *   orderLines         19,959  khddnr（工程任务路线导航）
 *   shippingDocs       7,359  xsfhdml（发货台账 VIEWS）
 *   returnDocs           810   xsfhdml thbs=1
 *   noOrderShippingDocs 1,459  xsfhdml 无订单号
 *   noFlowDocs            50   xsfhdFlow 无拣配
 *   toolingDisposal    6,805  mjsyjl（模具处置）
 *   statWorkerMonthly  4,577  statWorkerMonthly（人工成本源）
 *   moldCustodyRows      169   modelInOut（模具外发）
 *   employeeStationRows 1,276  employeeStation
 *   coveredEmployees   1,007   employeeStation 去重 ygdm
 *   employeeTotal      4,030   employee
 *   employeeActive       456   employee status=active（F31 后）
 *   equipmentTotal       96     设备（pubsbxx 100 - 4 外协厂）→ 见查询：非外协行
 *   unfulfilledOrders  5,369   未交订单（sales_order-line 口径，取 count distinct）
 *   shippingLinkedDocs 10,109  xsfhdnr 去重 ddbh（带订单号发货）
 *   jobStations           39   pubJobStation
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface WorkbenchFactsRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const WORKBENCH_FACTS: WorkbenchFactsRouteDef[] = [
  { path: 'page/workbench-facts', method: 'GET', kind: 'query' },
];

interface FactRow { k: string; v: string }

export function createWorkbenchFactsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/workbench-facts', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    // 一次查询拿全部 facts（records_data 按 kind 聚合 + 常规表）。
    const r = await pool.query<FactRow>(
      `select k, v from (
         select 'purchaseArrivals' k, count(*)::text v from records_data where tenant_id=$1 and kind='legacy.full.cljhcgdml'
         union all
         select 'cashFlowDocs', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.hkhl'
         union all
         select 'kbDocs', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.docFileDetails'
         union all
         select 'orderLines', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.khddnr'
         union all
         select 'shippingDocs', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml'
         union all
         select 'returnDocs', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.xsfhdml' and (doc->>'thbs')='1'
         union all
         select 'noOrderShippingDocs', count(*)::text
           from records_data h
            where h.tenant_id=$1 and h.kind='legacy.full.xsfhdml'
              and not exists (select 1 from records_data d where d.tenant_id=$1 and d.kind='legacy.full.xsfhdnr'
                                and d.doc->>'xsfhdh'=h.doc->>'xsfhdh' and nullif(d.doc->>'ddbh','') is not null)
         union all
         select 'noFlowDocs', count(*)::text
           from records_data h
            where h.tenant_id=$1 and h.kind='legacy.full.xsfhdml'
              and not exists (select 1 from records_data f where f.tenant_id=$1 and f.kind='legacy.full.xsfhdFlow'
                                and f.doc->>'xsfhdh'=h.doc->>'xsfhdh')
         union all
         select 'toolingDisposal', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.mjsyjl'
         union all
         select 'statWorkerMonthly', count(*)::text from records_data where tenant_id=$1 and kind='statWorkerMonthly'
         union all
         select 'employeeStationRows', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.employeeStation'
         union all
         select 'coveredEmployees', count(distinct doc->>'ygdm')::text from records_data where tenant_id=$1 and kind='legacy.full.employeeStation'
         union all
         select 'jobStations', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.pubJobStation'
         union all
         select 'moldCustodyRows', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.modelInOut'
         union all
         select 'shippingLinkedDocs', count(distinct doc->>'ddbh')::text from records_data where tenant_id=$1 and kind='legacy.full.xsfhdnr' and coalesce(doc->>'ddbh','')<>''
         union all
         select 'operators', (select count(*)::text from user_account where tenant_id=$1)
         union all
         select 'employeeTotal', (select count(*)::text from employee where tenant_id=$1)
         union all
         select 'employeeActive', (select count(*)::text from employee where tenant_id=$1 and status='active')
         union all
         select 'customerQuotes', (select count(*)::text from customer_quote where tenant_id=$1)
         union all
         select 'qualityDispositions', (select count(*)::text from quality_disposition_decision where tenant_id=$1)
         union all
         select 'receipts', (select count(*)::text from goods_receipt where tenant_id=$1)
         union all
         select 'fhdmlDocs', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.fhdml'
         union all
         select 'salesOrders', (select count(*)::text from sales_order where tenant_id=$1)
         union all
         select 'salesOrderLines', (select count(*)::text from sales_order_line where tenant_id=$1)
         union all
         select 'productionOrders', (select count(*)::text from production_order where tenant_id=$1)
         union all
         select 'productionReports', (select count(*)::text from production_report where tenant_id=$1)
         union all
         select 'productionReportLines', (select count(*)::text from production_report_line where tenant_id=$1)
         union all
         select 'productSpecs', (select count(*)::text from product_spec where tenant_id=$1)
         union all
         select 'materialRequisitions', (select count(*)::text from material_requisition where tenant_id=$1)
         union all
         select 'subcontractOrders', (select count(*)::text from subcontract_order where tenant_id=$1)
         union all
         select 'laborEntries', (select count(*)::text from labor_entry where tenant_id=$1)
         union all
         select 'inventoryTxns', (select count(*)::text from inventory_txn where tenant_id=$1)
         union all
         select 'materialLots', (select count(*)::text from material_lot where tenant_id=$1)
         union all
         select 'aluminiumPriceDays', count(*)::text from records_data where tenant_id=$1 and kind='legacy.full.cjAlPrice'
         union all
         select 'inventoryBalances', (select count(*)::text from inventory_balance where tenant_id=$1)
       ) t order by k`,
      [tenantId],
    );

    const facts: Record<string, number> = {};
    for (const row of r.rows) facts[row.k] = Number(row.v);

    // legacyKinds：records_data 里全部 legacy.full.* 的 kind 计数（口径注记「老库 X 表 N 行」现算用）。
    const kindsR = await pool.query<FactRow>(
      `select replace(kind,'legacy.full.','') k, count(*)::text v
         from records_data where tenant_id=$1 and kind like 'legacy.full.%' group by 1`,
      [tenantId],
    );
    const legacyKinds: Record<string, number> = {};
    for (const row of kindsR.rows) legacyKinds[row.k] = Number(row.v);

    return {
      facts,
      legacyKinds,
      note: '全站导航/统计卡业务数字唯一真值源（P10/F33）：records_data 按 kind 现算 + 常规表现算。'
        + 'legacyKinds 给全部现有表行数（键=去掉 legacy.full. 前缀的 kind）。'
        + '前端取不到键就显示「—」，不得回落静态数字。口径变更须同步本文件头注释。',
    };
  });

  return routes;
}
