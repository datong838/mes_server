/**
 * admin-task-routes.page.ts —— M4-c 第二批（D 端）：任务路由管理（列表 + 创建 + 改状态）。
 *
 * 前端：D 端 `adminTaskRoute`
 *   GET  /api/tnet/admin/task-routes?keyword&status&page&pageSize → {items,total,page,pageSize}
 *   POST /api/tnet/admin/task-routes                             → AdminTaskRoute
 *   PUT  /api/tnet/admin/task-routes/<id>  {status}              → AdminTaskRoute
 *
 * PUT 这一条是 page 层第一次支持非 GET/POST 方法（2026-11-29 放开）：
 * 前端本来就是 PUT 更新状态，硬要求改成 POST 只会让页面对不上，所以放开而不是改前端。
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_TASK_ROUTE = 'adminTaskRoute';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  kind: 'command' | 'query';
}

export const ADMIN_TASK_ROUTES_PAGES: PageRouteDef[] = [
  { path: 'admin/task-routes', method: 'GET', kind: 'query' },
  { path: 'admin/task-routes', method: 'POST', kind: 'command' },
  { path: 'admin/task-routes/{}', method: 'PUT', kind: 'command' },
];

type RouteStatus = 'enabled' | 'disabled';

interface TaskRouteDoc {
  id: string;
  name: string;
  accountId: string;
  terminalId: string;
  profileId: string;
  status: RouteStatus;
  updatedAt: string;
}

const STATUSES: RouteStatus[] = ['enabled', 'disabled'];

export function createAdminTaskRoutesHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET admin/task-routes', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 20)));
    return readList<TaskRouteDoc>({
      pool, kind: KIND_TASK_ROUTE,
      filters: [['status', str(query?.status)]],
      keyword: { field: 'name', value: str(query?.keyword) },
      page, pageSize, withPaging: true,
    });
  });

  routes.set('POST admin/task-routes', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const name = str(b.name);
    const accountId = str(b.accountId);
    const terminalId = str(b.terminalId);
    const profileId = str(b.profileId);
    const status = str(b.status) ?? 'enabled';
    if (!name) throw pageFail('INVALID_INPUT', 'name 不能为空');
    if (!accountId) throw pageFail('INVALID_INPUT', 'accountId 不能为空');
    if (!terminalId) throw pageFail('INVALID_INPUT', 'terminalId 不能为空');
    if (!profileId) throw pageFail('INVALID_INPUT', 'profileId 不能为空');
    if (!STATUSES.includes(status as RouteStatus)) throw pageFail('INVALID_INPUT', `status 取值非法：${status}`);

    const s = storeOf(pool);
    const id = `TR-${randomUUID()}`;
    const doc: TaskRouteDoc = {
      id, name, accountId, terminalId, profileId,
      status: status as RouteStatus, updatedAt: new Date().toISOString(),
    };
    await s.insert(KIND_TASK_ROUTE, id, doc);
    return doc;
  });

  routes.set('PUT admin/task-routes/{}', async (input) => {
    const boxed = asPageInput(input) as { params?: Record<string, string>; body?: unknown };
    const id = boxed.params?.id ?? '';
    if (!id) throw pageFail('INVALID_INPUT', '任务路由 ID 不能为空');
    const b = (boxed.body ?? {}) as Record<string, unknown>;
    const status = str(b.status);
    if (!status || !STATUSES.includes(status as RouteStatus)) {
      throw pageFail('INVALID_INPUT', `status 取值非法：${String(status)}`);
    }

    const s = storeOf(pool);
    const cur = await s.get<TaskRouteDoc>(KIND_TASK_ROUTE, id);
    if (cur === undefined) throw pageFail('NOT_FOUND', `任务路由不存在：${id}`, 404);
    const next: TaskRouteDoc = { ...cur.doc, status: status as RouteStatus, updatedAt: new Date().toISOString() };
    // 这里用 put（整行覆盖）而不是 patch：该 doc 没有业务版本字段，
    // patch 会因"无可 CAS 版本"显式失败（JsonStore 的既定规则），不是偷懒。
    await s.put(KIND_TASK_ROUTE, id, next);
    return next;
  });

  return routes;
}
