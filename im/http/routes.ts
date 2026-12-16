/**
 * cloud/im/http/routes.ts —— IM 服务端 HTTP 入口（独立前缀 /api/im/*）。
 *
 * 为什么不进 594 契约表：契约表是冻结的、由设计库机械生成，且起服自检按条数断言；
 * 硬塞新 api 会让「契约 594 / 可路由 123」这些数字失真。参照 auth 的做法，
 * 用独立前缀挂 beforeRoute（见 cloud/server/src/index.ts），响应仍走统一判别式结构。
 *
 * 本文件只做「前缀判断 + 路由表分发」；依赖装配在 context.ts，
 * 各端点 handler 在 handlers/ 下按域拆分（health / usersig / send / chat / archive）。
 *
 * 端点：
 *   GET  /api/im/health          —— 配置自检（只报有没有，不回密钥）
 *   POST /api/im/usersig         —— 签发 UserSig（服务端持有 SecretKey）
 *   POST /api/im/send            —— 发送消息（模板渲染 + 一岗一号 + 幂等）
 *   POST /api/im/scan            —— 存档事后扫描（需要存档源接线，未接时 501）
 *   GET  /api/im/archive/status  —— 存档链路状态（未接时 wired=false）
 *   GET  /api/im/groups          —— 视觉稿群 key → 真实 IM groupID 映射（前端联动用）
 *   GET  /api/im/messages        —— 只读拉群消息（前端聊天框轮询用，不落库、不扫描）
 *   POST /api/im/group-message/send —— 往真实 IM 群发文本（端到端链路发送端）
 *   POST /api/im/sync/register   —— 多端同步：设备登记（每账号 ≤8 台）
 *   POST /api/im/sync/resume     —— 多端同步：按 since 增量拉消息/群事件/已读位点
 *   POST /api/im/sync/read       —— 多端同步：上报已读位点（max 合并）
 *   POST /api/im/sync/events     —— 多端同步：写入群成员变更事件（eventId 幂等）
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fail, IM_PREFIX } from './core.js';
import { createImContext, type ImRouteContext, type ImRoutesOptions } from './context.js';
import { healthHandler } from './handlers/health.js';
import { usersigHandler } from './handlers/usersig.js';
import { sendHandler } from './handlers/send.js';
import { groupMessageSendHandler, groupsHandler, messagesHandler } from './handlers/chat.js';
import { archivePullHandler, archiveStatusHandler, scanHandler } from './handlers/archive.js';
import {
  syncEventsHandler,
  syncReadHandler,
  syncRegisterHandler,
  syncResumeHandler,
} from './handlers/sync.js';

export { IM_PREFIX };
export type { ImRoutesOptions };

export interface ImRoutes {
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean>;
  /** 供定时器直接调用的一次拉取（不经过 HTTP）。未接库时抛错。 */
  pullOnce(groupIds?: string[], opts?: { pageSize?: number; maxPagesPerGroup?: number }): Promise<unknown>;
}

type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ImRouteContext,
) => Promise<void>;

interface RouteDef {
  route: string;
  method: string;
  handler: RouteHandler;
}

const ROUTES: readonly RouteDef[] = [
  { route: 'health', method: 'GET', handler: healthHandler },
  { route: 'groups', method: 'GET', handler: groupsHandler },
  { route: 'messages', method: 'GET', handler: messagesHandler },
  { route: 'group-message/send', method: 'POST', handler: groupMessageSendHandler },
  { route: 'usersig', method: 'POST', handler: usersigHandler },
  { route: 'send', method: 'POST', handler: sendHandler },
  { route: 'scan', method: 'POST', handler: scanHandler },
  { route: 'archive/pull', method: 'POST', handler: archivePullHandler },
  { route: 'archive/status', method: 'GET', handler: archiveStatusHandler },
  { route: 'sync/register', method: 'POST', handler: syncRegisterHandler },
  { route: 'sync/resume', method: 'POST', handler: syncResumeHandler },
  { route: 'sync/read', method: 'POST', handler: syncReadHandler },
  { route: 'sync/events', method: 'POST', handler: syncEventsHandler },
];

export function createImRoutes(options: ImRoutesOptions = {}): ImRoutes {
  const ctx = createImContext(options);

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (!path.startsWith(IM_PREFIX)) return false;
    const route = path.slice(IM_PREFIX.length).replace(/\/+$/, '');
    const method = (req.method ?? 'GET').toUpperCase();

    const match = ROUTES.find((r) => r.route === route && r.method === method);
    if (match === undefined) {
      fail(res, 404, 'NOT_FOUND', `未知的 IM 端点: ${method} ${path}`);
      return true;
    }
    await match.handler(req, res, ctx);
    return true;
  }

  return { handle, pullOnce: ctx.pullOnce };
}
