/**
 * demand-conversion.page.ts —— M4-c 第一批（D 端）：预测需求转订单（列表 + 批量转换）。
 *
 * 前端：`client.get('/api/tnet/demand-conversion/list', {keyword,status,page,pageSize})`
 *       `client.post('/api/tnet/demand-conversion/convert', {demandIds,idempotencyKey,remark?})`
 * 响应形状：列表 `{items,total,page,pageSize}`；转换 `{orderId,convertedCount,idempotencyKey}`。
 *
 * 转换是真状态迁移：逐条 CAS 把 `status` 从 PENDING/READY 改成 CONVERTED 并推进 version。
 * 任何一条 CAS 失败（被并发改过）→ 幂等记录不写、返回 409，避免"报成功但没改成"。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_DEMAND_CONVERSION = 'demandConversion';
export const KIND_CONVERSION_ORDER = 'conversionOrder';
export const KIND_IDEM_CONVERT = 'idempotency:page.demandConversion.convert';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const DEMAND_CONVERSION_PAGES: PageRouteDef[] = [
  { path: 'demand-conversion/list', method: 'GET', kind: 'query' },
  { path: 'demand-conversion/convert', method: 'POST', kind: 'command' },
];

type DemandStatus = 'PENDING' | 'READY' | 'CONVERTED' | 'REJECTED';

interface DemandDoc {
  demandId: string;
  customerId: string;
  customerName: string;
  productCode: string;
  productName: string;
  forecastQty: number;
  unit: string;
  forecastDate: string;
  status: DemandStatus;
  version: number;
  updatedAt: string;
}

export function createDemandConversionHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET demand-conversion/list', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 20)));
    return readList<DemandDoc>({
      pool, kind: KIND_DEMAND_CONVERSION,
      filters: [['status', str(query?.status)]],
      keyword: { field: 'customerName', value: str(query?.keyword) },
      page, pageSize, withPaging: true,
    });
  });

  routes.set('POST demand-conversion/convert', async (input) => {
    const { body, headers } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(b.demandIds) ? b.demandIds.filter((x): x is string => typeof x === 'string') : [];
    if (ids.length === 0) throw pageFail('INVALID_ARGUMENT', 'demandIds 不能为空');
    const idemKey = str(b.idempotencyKey) ?? str(headers?.['idempotency-key']);
    if (!idemKey) throw pageFail('INVALID_ARGUMENT', 'idempotencyKey 不能为空（幂等键）');

    const s = storeOf(pool);
    const idem = await s.get<{ response: { orderId: string; convertedCount: number; idempotencyKey: string } }>(
      KIND_IDEM_CONVERT, idemKey,
    );
    if (idem !== undefined) return { ...idem.doc.response, replayed: true };

    const converted: string[] = [];
    for (const id of ids) {
      const cur = await s.get<DemandDoc>(KIND_DEMAND_CONVERSION, id);
      if (cur === undefined) throw pageFail('NOT_FOUND', `预测需求不存在：${id}`, 404);
      if (cur.doc.status === 'CONVERTED') { converted.push(id); continue; }
      if (cur.doc.status === 'REJECTED') {
        throw pageFail('CONFLICT', `预测需求已驳回，不能转换：${id}`, 409);
      }
      const now = new Date().toISOString();
      const patched = await s.patch<DemandDoc>(
        KIND_DEMAND_CONVERSION, id, String(cur.doc.version), (d) => ({
          ...d, status: 'CONVERTED', version: d.version + 1, updatedAt: now,
        }),
      );
      if (patched === undefined) throw pageFail('CONFLICT', `版本冲突，请重试：${id}`, 409);
      converted.push(id);
    }

    const now = new Date().toISOString();
    const orderId = `ORD-${idemKey}`;
    await s.insert(KIND_CONVERSION_ORDER, orderId, {
      orderId, demandIds: converted, remark: str(b.remark) ?? null, createdAt: now,
    });
    const response = { orderId, convertedCount: converted.length, idempotencyKey: idemKey };
    await s.put(KIND_IDEM_CONVERT, idemKey, { response });
    return { ...response, replayed: false };
  });

  return routes;
}
