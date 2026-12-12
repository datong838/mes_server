/**
 * message-center.page.ts —— 消息中心（业务待办聚合）（2026-12-09）
 *
 * 前端页面：/page/messages（messageCenter/messageCenter.tsx）
 *
 * **老库没有"消息/通知"表**（无 message/notification kind）。所以这里不造消息假数据，
 * 改为把「各域真实未完成事项」聚合成待办提醒 —— 每一条都是一个可核实计数：
 *
 *   1) 报工数量差异：khddPmDetails 按 prjNo 的计划量 > produceFinishDetails 实报量 的项目数
 *   2) 仓储待办：入库单 clrkdml 张数 + 出库单（ckdh#ckbmdm）去重张数
 *   3) 收付款待审核：hkhl（货款回款流水）auditState='00' 的笔数
 *   4) 物料需求待批：新库 material_requisition status='pending' 的申请单数
 *
 * 端点：GET page/messageCenter
 * 返回：{ items: [{id, domain, title, count, unit, tone, href, detail}], total, asOf, note }
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface MessageCenterRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const MESSAGE_CENTER_PAGES: MessageCenterRouteDef[] = [
  { path: 'page/messageCenter', method: 'GET', kind: 'query' },
];

export function createMessageCenterHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/messageCenter', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const [diff, wh, cash, req] = await Promise.all([
      // 1) 报工差异项目数：计划量 > 实报量
      pool.query<{ c: string }>(
        `with plan as (
           select coalesce(doc->>'prjNo','') prj,
                  coalesce(sum(nullif(doc->>'ypczl','')::numeric),0) planw
             from records_data
            where tenant_id=$1 and kind='legacy.full.khddPmDetails'
              and btrim(coalesce(doc->>'prjNo','')) <> ''
            group by 1),
         done as (
           select coalesce(doc->>'prjNo','') prj,
                  coalesce(sum(nullif(doc->>'weight','')::numeric),0) actualw
             from records_data
            where tenant_id=$1 and kind='legacy.full.produceFinishDetails'
              and btrim(coalesce(doc->>'prjNo','')) <> ''
            group by 1)
         select count(*)::text c from plan
           left join done on done.prj = plan.prj
          where plan.planw > coalesce(done.actualw, 0)`, [tenantId]),
      // 2) 仓储待办：入库单 + 出库单（按单号+部门去重）
      pool.query<{ c: string }>(
        `select (
           (select count(*) from records_data where tenant_id=$1 and kind='legacy.full.clrkdml')
         + (select count(distinct (coalesce(doc->>'ckdh','') || '#' || coalesce(doc->>'ckbmdm','')))
              from records_data where tenant_id=$1 and kind='legacy.full.clckdnr')
         )::text c`, [tenantId]),
      // 3) 收付款待审核：hkhl 原码 00
      pool.query<{ c: string }>(
        `select count(*)::text c from records_data
          where tenant_id=$1 and kind='legacy.full.hkhl'
            and coalesce(doc->>'auditState','') = '00'`, [tenantId]),
      // 4) 物料需求待批：新库 material_requisition
      pool.query<{ c: string }>(
        `select count(*)::text c from material_requisition
          where tenant_id=$1 and status = 'pending'`, [tenantId]),
    ]);

    const items = [
      {id: 'qc-diff', domain: '生产', title: '报工数量差异待核', count: Number(diff.rows[0]?.c ?? 0), unit: '个项目',
        tone: 'warn', href: '#/page/correction-journey', detail: '计划量大于实报量的排产项目，需现场核对'},
      {id: 'wh-task', domain: '仓储', title: '仓储单据待办', count: Number(wh.rows[0]?.c ?? 0), unit: '张',
        tone: 'wait', href: '#/page/warehouse-task-route', detail: '入库单 + 出库单（按单号+部门去重）'},
      {id: 'cash-audit', domain: '资金', title: '收付款待审核', count: Number(cash.rows[0]?.c ?? 0), unit: '笔',
        tone: 'wait', href: '#/page/finance-task-route', detail: '货款回款流水未审核（原码 00）'},
      {id: 'req-pending', domain: '物料', title: '物料需求待批', count: Number(req.rows[0]?.c ?? 0), unit: '张',
        tone: 'info', href: '#/page/material-requisition', detail: '新库物料需求申请 pending 状态'},
    ];

    return {
      items,
      total: items.reduce((s, i) => s + i.count, 0),
      asOf: new Date().toISOString().slice(0, 10),
      note: '老库没有消息/通知表，这里是把各域真实未完成事项聚合成待办提醒；每条都可点进对应页面办理。'
        + '已读状态只保存在本机工作会话，不写服务端。',
    };
  });

  return routes;
}
