/**
 * controlled-outputs.page.ts —— M4-c 第二批（D 端）：报表模板 + 受控输出申请。
 *
 * 前端：D 端 `controlledOutput`
 *   GET  /api/tnet/report-templates      → {items: ReportTemplate[]}
 *   GET  /api/tnet/controlled-outputs    → {items: ControlledOutputRecord[]}
 *   POST /api/tnet/controlled-outputs    → ControlledOutputRecord（body.idempotencyKey 为幂等键）
 *
 * 模板是只读参考数据（`reportTemplate`），申请单是 `controlledOutput`。
 * 幂等键来自 body（前端就是放 body 的），同键重放返回首次申请单。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_REPORT_TEMPLATE = 'reportTemplate';
export const KIND_CONTROLLED_OUTPUT = 'controlledOutput';
export const KIND_IDEM_OUTPUT = 'idempotency:page.controlledOutputs.create';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const CONTROLLED_OUTPUTS_PAGES: PageRouteDef[] = [
  { path: 'report-templates', method: 'GET', kind: 'query' },
  { path: 'controlled-outputs', method: 'GET', kind: 'query' },
  { path: 'controlled-outputs', method: 'POST', kind: 'command' },
];

type OutFormat = 'pdf' | 'xlsx' | 'csv';

interface TemplateDoc {
  id: string;
  name: string;
  version: string;
  format: OutFormat;
  controlled: boolean;
  updatedAt: string;
}

interface OutputDoc {
  id: string;
  templateId: string;
  templateName: string;
  format: OutFormat;
  status: 'pending' | 'approved' | 'rejected' | 'generated';
  requestedBy: string;
  requestedAt: string;
  idempotencyKey: string;
}

const FORMATS: OutFormat[] = ['pdf', 'xlsx', 'csv'];

export function createControlledOutputsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET report-templates', async () => {
    const res = await readList<TemplateDoc>({
      pool, kind: KIND_REPORT_TEMPLATE, filters: [], page: 1, pageSize: 200, withPaging: false,
    });
    return { items: res.items };
  });

  routes.set('GET controlled-outputs', async () => {
    const res = await readList<OutputDoc>({
      pool, kind: KIND_CONTROLLED_OUTPUT, filters: [], page: 1, pageSize: 200, withPaging: false,
    });
    return { items: res.items };
  });

  routes.set('POST controlled-outputs', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const templateId = str(b.templateId);
    const format = str(b.format);
    const requestedBy = str(b.requestedBy);
    const idemKey = str(b.idempotencyKey);
    if (!templateId) throw pageFail('INVALID_INPUT', 'templateId 不能为空');
    if (!format || !FORMATS.includes(format as OutFormat)) {
      throw pageFail('INVALID_INPUT', `format 非法：${String(format)}`);
    }
    if (!requestedBy) throw pageFail('INVALID_INPUT', 'requestedBy 不能为空');
    if (!idemKey) throw pageFail('INVALID_INPUT', 'idempotencyKey 不能为空（幂等键）');

    const s = storeOf(pool);
    const idem = await s.get<{ response: OutputDoc }>(KIND_IDEM_OUTPUT, idemKey);
    if (idem !== undefined) return { ...idem.doc.response, replayed: true };

    const tpl = await s.get<TemplateDoc>(KIND_REPORT_TEMPLATE, templateId);
    if (tpl === undefined) throw pageFail('NOT_FOUND', `报表模板不存在：${templateId}`, 404);

    const doc: OutputDoc = {
      id: `OUT-${idemKey}`, templateId, templateName: tpl.doc.name,
      format: format as OutFormat, status: 'pending', requestedBy,
      requestedAt: new Date().toISOString(), idempotencyKey: idemKey,
    };
    await s.insert(KIND_CONTROLLED_OUTPUT, doc.id, doc);
    await s.put(KIND_IDEM_OUTPUT, idemKey, { response: doc });
    return { ...doc, replayed: false };
  });

  return routes;
}
