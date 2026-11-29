/**
 * freight-handoff.page.ts —— M4-c 第一批（D 端）：运输费用资料交接（列表 + 交接提交）。
 *
 * 前端：`http.get('/api/tnet/freight-handoff')`
 *       `http.post('/api/tnet/freight-handoff', HandoffSubmitInput, {...})`
 * 响应形状：列表 `{items,total}`；提交 `{handoffId,shipmentNo,status:'HANDED_OFF',idempotencyKey}`。
 *
 * 幂等键由前端按 `freight-handoff:<shipmentNo>:<carrier>:<amount>:<currency>` 生成并放在
 * header；这里同时接受 body.idempotencyKey 与 header，缺一则用业务键派生。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_FREIGHT_HANDOFF = 'freightHandoff';
export const KIND_IDEM_HANDOFF = 'idempotency:page.freightHandoff.submit';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const FREIGHT_HANDOFF_PAGES: PageRouteDef[] = [
  { path: 'freight-handoff', method: 'GET', kind: 'query' },
  { path: 'freight-handoff', method: 'POST', kind: 'command' },
];

interface HandoffDoc {
  id: string;
  shipmentNo: string;
  carrierName: string;
  freightAmount: number;
  currency: string;
  remark?: string;
  handoffStatus: 'PENDING' | 'HANDED_OFF' | 'REJECTED';
  handoffAt: string | null;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export function createFreightHandoffHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET freight-handoff', async (input) => {
    const { query } = asPageInput(input);
    return readList<HandoffDoc>({
      pool, kind: KIND_FREIGHT_HANDOFF, filters: [],
      keyword: { field: 'shipmentNo', value: str(query?.keyword) },
      page: 1, pageSize: 200, withPaging: false,
    });
  });

  routes.set('POST freight-handoff', async (input) => {
    const { body, headers } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const shipmentNo = str(b.shipmentNo);
    const carrierName = str(b.carrierName);
    const currency = str(b.currency);
    const amountRaw = b.freightAmount;
    if (!shipmentNo) throw pageFail('INVALID_SHIPMENT_NO', 'shipmentNo 不能为空');
    if (!carrierName) throw pageFail('INVALID_CARRIER_NAME', 'carrierName 不能为空');
    if (!currency) throw pageFail('INVALID_CURRENCY', 'currency 不能为空');
    if (typeof amountRaw !== 'number' || !Number.isFinite(amountRaw) || amountRaw <= 0) {
      throw pageFail('INVALID_AMOUNT', 'freightAmount 必须是正数');
    }

    const idemKey = str(b.idempotencyKey) ?? str(headers?.['idempotency-key'])
      ?? `freight-handoff:${shipmentNo}:${carrierName.trim()}:${amountRaw}:${currency}`;

    const s = storeOf(pool);
    const idem = await s.get<{ response: HandoffDoc }>(KIND_IDEM_HANDOFF, idemKey);
    if (idem !== undefined) {
      const d = idem.doc.response;
      return {
        handoffId: d.id, shipmentNo: d.shipmentNo, status: 'HANDED_OFF',
        idempotencyKey: d.idempotencyKey, replayed: true,
      };
    }

    const now = new Date().toISOString();
    const doc: HandoffDoc = {
      id: `FH-${idemKey.slice(-24)}`, shipmentNo, carrierName, freightAmount: amountRaw,
      currency, remark: str(b.remark), handoffStatus: 'HANDED_OFF', handoffAt: now,
      idempotencyKey: idemKey, createdAt: now, updatedAt: now,
    };
    await s.insert(KIND_FREIGHT_HANDOFF, doc.id, doc);
    await s.put(KIND_IDEM_HANDOFF, idemKey, { response: doc });
    return {
      handoffId: doc.id, shipmentNo, status: 'HANDED_OFF', idempotencyKey: idemKey, replayed: false,
    };
  });

  return routes;
}
