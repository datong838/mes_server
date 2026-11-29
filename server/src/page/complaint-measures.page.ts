/**
 * complaint-measures.page.ts —— M4-c 第一批（D 端）：客诉措施（列表 + 创建）。
 *
 * 前端：`http.get('/api/tnet/complaint-measures', {keyword,status,page,pageSize})`
 *       `http.post('/api/tnet/complaint-measures', CreateComplaintMeasureInput)`
 * 响应形状照前端类型 `ComplaintMeasureListResult`：{items,total,page,pageSize}。
 *
 * 幂等：创建用 body.requestId（前端就是把它放 body 里的），同键重放返回首次结果。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_COMPLAINT_MEASURE = 'complaintMeasure';
export const KIND_IDEM_CREATE = 'idempotency:page.complaintMeasures.create';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const COMPLAINT_MEASURES_PAGES: PageRouteDef[] = [
  { path: 'complaint-measures', method: 'GET', kind: 'query' },
  { path: 'complaint-measures', method: 'POST', kind: 'command' },
];

interface MeasureDoc {
  id: string;
  complaintId: string;
  customerName: string;
  issue: string;
  measure: string;
  owner: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'CLOSED';
  createdAt: string;
  updatedAt: string;
}

const STATUSES = ['OPEN', 'IN_PROGRESS', 'CLOSED'] as const;

export function createComplaintMeasuresHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET complaint-measures', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 20)));
    return readList<MeasureDoc>({
      pool, kind: KIND_COMPLAINT_MEASURE,
      filters: [['status', str(query?.status)]],
      keyword: { field: 'customerName', value: str(query?.keyword) },
      page, pageSize, withPaging: true,
    });
  });

  routes.set('POST complaint-measures', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const complaintId = str(b.complaintId);
    const customerName = str(b.customerName);
    const issue = str(b.issue);
    const measure = str(b.measure);
    const owner = str(b.owner);
    if (!complaintId) throw pageFail('INVALID_PARAM', 'complaintId 不能为空');
    if (!customerName) throw pageFail('INVALID_PARAM', 'customerName 不能为空');
    if (!issue) throw pageFail('INVALID_PARAM', 'issue 不能为空');
    if (!measure) throw pageFail('INVALID_PARAM', 'measure 不能为空');
    if (!owner) throw pageFail('INVALID_PARAM', 'owner 不能为空');
    const status = str(b.status) ?? 'OPEN';
    if (!STATUSES.includes(status as (typeof STATUSES)[number])) {
      throw pageFail('INVALID_PARAM', `status 非法：${status}`);
    }
    const requestId = str(b.requestId);
    if (!requestId) throw pageFail('INVALID_PARAM', 'requestId 不能为空（幂等键）');

    const s = storeOf(pool);
    const idem = await s.get<{ response: MeasureDoc }>(KIND_IDEM_CREATE, requestId);
    if (idem !== undefined) return { ...idem.doc.response, replayed: true };

    const now = new Date().toISOString();
    const doc: MeasureDoc = {
      id: `CM-${requestId}`, complaintId, customerName, issue, measure, owner,
      status: status as MeasureDoc['status'], createdAt: now, updatedAt: now,
    };
    await s.insert(KIND_COMPLAINT_MEASURE, doc.id, doc);
    await s.put(KIND_IDEM_CREATE, requestId, { response: doc });
    return { ...doc, replayed: false };
  });

  return routes;
}
