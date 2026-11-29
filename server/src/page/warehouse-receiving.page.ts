/**
 * warehouse-receiving.page.ts —— M4-2 第三页：收货（列表 + 准备检验）。
 *
 * 前端：
 *   GET  /api/tnet/page/warehouseReceiving?keyword&inspectionStatus&page&pageSize
 *   POST /api/tnet/page/warehouseReceiving/prepareInspection {lineId}
 *
 * 数据 kind = `warehouseReceivingLine`；准备检验是唯一写动作：
 * 只把 `inspectionPreparedAt` 打上（不改检验结论），并按 lineId 幂等（重复提交直接回放）。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_RECEIVING_LINE = 'warehouseReceivingLine';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const WAREHOUSE_RECEIVING_PAGES: PageRouteDef[] = [
  { path: 'page/warehouseReceiving', method: 'GET', kind: 'query' },
  { path: 'page/warehouseReceiving/prepareInspection', method: 'POST', kind: 'command' },
];

interface ReceivingLineDoc {
  id: string;
  materialCode: string;
  materialName: string;
  batchNo: string;
  quantity: number;
  unit: string;
  supplier: string;
  receivedAt: string;
  inspectionStatus: 'PENDING' | 'PASSED' | 'FAILED';
  inspectionPreparedAt?: string | null;
  [k: string]: unknown;
}

export function createWarehouseReceivingHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/warehouseReceiving', async (input) => {
    const { query } = asPageInput(input);
    const page = num(query?.page, 1);
    const pageSize = Math.min(200, num(query?.pageSize, 20));
    return readList<ReceivingLineDoc>({
      pool,
      kind: KIND_RECEIVING_LINE,
      filters: [['inspectionStatus', str(query?.inspectionStatus)]],
      keyword: { field: 'materialCode', value: str(query?.keyword) },
      page,
      pageSize,
      withPaging: true, // 前端 ReceivingPageResult 带 page/pageSize
    });
  });

  routes.set('POST page/warehouseReceiving/prepareInspection', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as { lineId?: unknown };
    const lineId = str(b.lineId);
    if (lineId === undefined) throw pageFail('E_LINE_ID_REQUIRED', 'lineId 不能为空');

    const store = storeOf(pool);
    const cur = await store.get<ReceivingLineDoc>(KIND_RECEIVING_LINE, lineId);
    if (cur === undefined) throw pageFail('E_LINE_NOT_FOUND', `收货行不存在：${lineId}`, 404);

    if (typeof cur.doc.inspectionPreparedAt === 'string') {
      return { ok: true, lineId, inspectionStatus: cur.doc.inspectionStatus, preparedAt: cur.doc.inspectionPreparedAt, replayed: true };
    }

    const preparedAt = new Date().toISOString();
    // CAS：用业务版本做键（本 kind 的 version 是数字，转字符串比较与 JsonStore 约定一致）
    const patched = await store.patch<ReceivingLineDoc>(KIND_RECEIVING_LINE, lineId, String(cur.doc.version ?? 1), (d) => ({
      ...d,
      inspectionPreparedAt: preparedAt,
      version: Number(d.version ?? 1) + 1,
      updatedAt: preparedAt,
    }));
    if (patched === undefined) throw pageFail('E_VERSION_CONFLICT', '版本冲突，请重试', 409);
    return { ok: true, lineId, inspectionStatus: patched.inspectionStatus, preparedAt, replayed: false };
  });

  return routes;
}
