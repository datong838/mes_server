/**
 * message-center.page.ts —— 消息中心（业务待办聚合）（2026-12-09；B02 2026-12-17 抽出共享查询）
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
 * B02（Q2 T2）：四段计数 SQL 已抽到 collaboration/pending-sources.ts，
 * 消息中心、创建前置门（collaboration/task-ontology.ts）与悬单任务批次（pending-batch.ts）
 * 共用同一口径，避免两处 SQL 漂移。
 *
 * 端点：GET page/messageCenter
 * 返回：{ items: [{id, domain, title, count, unit, tone, href, detail}], total, asOf, note }
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';
import { PENDING_SEGMENTS, queryPendingSegmentCounts } from '../collaboration/pending-sources.js';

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
    const counts = await queryPendingSegmentCounts(pool, tenantId);

    const items = PENDING_SEGMENTS.map((def) => ({
      id: def.id,
      domain: def.domain,
      title: def.title,
      count: counts[def.id],
      unit: def.unit,
      tone: def.tone,
      href: def.href,
      detail: def.detail,
    }));

    return {
      items,
      total: items.reduce((s, i) => s + i.count, 0),
      asOf: new Date().toISOString().slice(0, 10),
      note: '现有数据没有消息/通知表，这里是把各域真实未完成事项聚合成待办提醒；每条都可点进对应页面办理。'
        + '已读状态只保存在本机工作会话，不写服务端。',
    };
  });

  return routes;
}
