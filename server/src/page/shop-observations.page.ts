/**
 * shop-observations.page.ts —— M4-c 第一批（H 端）：车间现场观察（列表 + 新建）。
 *
 * 前端：`API_BASE = '/api/tnet/shop-observations'`，GET 列表 + POST 新建。
 * 响应形状：列表 `{items,total,page,pageSize}`。
 *
 * 前端还有 `PATCH /api/tnet/shop-observations/{id}` 改状态——page 层只支持 GET/POST
 * （RouteKind 只有 command/query），该端点在 M4-c 对照表里已标注"需改写为 POST 动作"，
 * 本模块**不注册 PATCH**，避免注册了却按 GET 误判方法。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_SHOP_OBSERVATION = 'shopObservation';
export const KIND_IDEM_CREATE = 'idempotency:page.shopObservations.create';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const SHOP_OBSERVATIONS_PAGES: PageRouteDef[] = [
  { path: 'shop-observations', method: 'GET', kind: 'query' },
  { path: 'shop-observations', method: 'POST', kind: 'command' },
];

type ObservationStatus = 'OPEN' | 'ACKED' | 'CLOSED';

interface ObservationDoc {
  id: string;
  shopId: string;
  title: string;
  detail: string;
  status: ObservationStatus;
  observer: string;
  observedAt: string;
  createdAt: string;
  updatedAt: string;
}

export function createShopObservationsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET shop-observations', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 20)));
    return readList<ObservationDoc>({
      pool, kind: KIND_SHOP_OBSERVATION,
      filters: [['shopId', str(query?.shopId)], ['status', str(query?.status)]],
      keyword: { field: 'title', value: str(query?.keyword) },
      page, pageSize, withPaging: true,
    });
  });

  routes.set('POST shop-observations', async (input) => {
    const { body, headers } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const shopId = str(b.shopId);
    const title = str(b.title);
    const detail = str(b.detail);
    const observer = str(b.observer);
    const observedAt = str(b.observedAt);
    if (!shopId) throw pageFail('INVALID_PARAM', 'shopId 不能为空');
    if (!title) throw pageFail('INVALID_PARAM', 'title 不能为空');
    if (!detail) throw pageFail('INVALID_PARAM', 'detail 不能为空');
    if (!observer) throw pageFail('INVALID_PARAM', 'observer 不能为空');
    if (!observedAt) throw pageFail('INVALID_PARAM', 'observedAt 不能为空');

    // 前端此页没有显式幂等键：用业务四元组派生，重复提交同一观察不重复建单
    const idemKey = str(headers?.['idempotency-key']) ?? `${shopId}:${title}:${observedAt}`;
    const s = storeOf(pool);
    const idem = await s.get<{ response: ObservationDoc }>(KIND_IDEM_CREATE, idemKey);
    if (idem !== undefined) return { ...idem.doc.response, replayed: true };

    const now = new Date().toISOString();
    const doc: ObservationDoc = {
      id: `OBS-${idemKey}`, shopId, title, detail, status: 'OPEN', observer,
      observedAt, createdAt: now, updatedAt: now,
    };
    await s.insert(KIND_SHOP_OBSERVATION, doc.id, doc);
    await s.put(KIND_IDEM_CREATE, idemKey, { response: doc });
    return { ...doc, replayed: false };
  });

  return routes;
}
