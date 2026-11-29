/**
 * energy-sharing.page.ts —— M4-c 第一批（D 端）：能源共享（配额列表 + 创建共享）。
 *
 * 前端：`http.get(`${API_BASE}/shares`)` / `http.post(`${API_BASE}/shares`, CreateShareRequest)`
 *       API_BASE = '/api/tnet/energy-sharing'
 * 响应形状：列表 `{items,total}`；创建 `{shareId,requestId,status,energyKwh,createdAt}`。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_ENERGY_SHARE = 'energyShare';
export const KIND_IDEM_SHARE = 'idempotency:page.energySharing.create';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const ENERGY_SHARING_PAGES: PageRouteDef[] = [
  { path: 'energy-sharing/shares', method: 'GET', kind: 'query' },
  { path: 'energy-sharing/shares', method: 'POST', kind: 'command' },
];

type ShareStatus = 'available' | 'allocated' | 'shared' | 'revoked';

interface ShareDoc {
  id: string;
  requestId: string;
  sourceId: string;
  siteId: string;
  siteName: string;
  energyKwh: number;
  status: ShareStatus;
  createdAt: string;
  updatedAt: string;
}

export function createEnergySharingHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET energy-sharing/shares', async (input) => {
    const { query } = asPageInput(input);
    return readList<ShareDoc>({
      pool, kind: KIND_ENERGY_SHARE,
      filters: [['status', str(query?.status)], ['siteId', str(query?.siteId)]],
      page: 1, pageSize: 200, withPaging: false,
    });
  });

  routes.set('POST energy-sharing/shares', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const requestId = str(b.requestId);
    const sourceId = str(b.sourceId);
    const targetSiteId = str(b.targetSiteId);
    const kwh = b.energyKwh;
    if (!requestId) throw pageFail('INVALID_ARGUMENT', 'requestId 不能为空（幂等键）');
    if (!sourceId) throw pageFail('INVALID_ARGUMENT', 'sourceId 不能为空');
    if (!targetSiteId) throw pageFail('INVALID_ARGUMENT', 'targetSiteId 不能为空');
    if (typeof kwh !== 'number' || !Number.isFinite(kwh) || kwh <= 0) {
      throw pageFail('INVALID_ARGUMENT', 'energyKwh 必须是正数');
    }

    const s = storeOf(pool);
    const idem = await s.get<{ response: ShareDoc }>(KIND_IDEM_SHARE, requestId);
    if (idem !== undefined) {
      const d = idem.doc.response;
      return {
        shareId: d.id, requestId: d.requestId, status: d.status,
        energyKwh: d.energyKwh, createdAt: d.createdAt, replayed: true,
      };
    }

    const now = new Date().toISOString();
    const doc: ShareDoc = {
      id: `ES-${requestId}`, requestId, sourceId, siteId: targetSiteId, siteName: targetSiteId,
      energyKwh: kwh, status: 'shared', createdAt: now, updatedAt: now,
    };
    await s.insert(KIND_ENERGY_SHARE, doc.id, doc);
    await s.put(KIND_IDEM_SHARE, requestId, { response: doc });
    return {
      shareId: doc.id, requestId, status: doc.status, energyKwh: doc.energyKwh,
      createdAt: doc.createdAt, replayed: false,
    };
  });

  return routes;
}
