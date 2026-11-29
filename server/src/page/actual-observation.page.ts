/**
 * actual-observation.page.ts —— M4-c 第二批（D 端）：现场观察与班次交接。
 *
 * 前端：D 端 `actualObservation`
 *   GET  /api/tnet/actual-observation/list   → **{code:0,message,data: ObservationItem[]}**
 *   POST /api/tnet/actual-observation/create → **{code:0,message,data: ObservationItem}**
 *
 * 注意形状：这一页的 repo 明确按 `ApiEnvelope` 取数（`env.data`），与其它 page 页
 * 直接吃原生 `{items,total}` 不同。page 层"不套 normalizeResult"的原则仍然成立
 * —— 这里返回的 envelope 是**本页契约的一部分**，由 page 模块自己产出，不由 server 套壳。
 * 差异已登记在 `tasknet/M4-云端联调手册.md` 的"响应形状差异"。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_ACTUAL_OBSERVATION = 'actualObservation';
export const KIND_IDEM_CREATE = 'idempotency:page.actualObservation.create';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const ACTUAL_OBSERVATION_PAGES: PageRouteDef[] = [
  { path: 'actual-observation/list', method: 'GET', kind: 'query' },
  { path: 'actual-observation/create', method: 'POST', kind: 'command' },
];

type ShiftCode = 'A' | 'B' | 'C';
type RiskLevel = 'low' | 'medium' | 'high';

interface ObservationItem {
  id: string;
  shift: ShiftCode;
  area: string;
  observer: string;
  observedAt: string;
  content: string;
  riskLevel: RiskLevel;
  handoverNote: string;
}

const SHIFTS: ShiftCode[] = ['A', 'B', 'C'];
const RISKS: RiskLevel[] = ['low', 'medium', 'high'];

/** 前端 repo 就是按 envelope 解包，形状必须一致。 */
function ok<T>(data: T): { code: number; message: string; data: T } {
  return { code: 0, message: 'ok', data };
}

export function createActualObservationHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET actual-observation/list', async (input) => {
    const { query } = asPageInput(input);
    const res = await readList<ObservationItem>({
      pool, kind: KIND_ACTUAL_OBSERVATION,
      filters: [['shift', str(query?.shift)]],
      page: 1, pageSize: 200, withPaging: false,
    });
    const items = [...res.items].sort((a, b) => String(b.observedAt).localeCompare(String(a.observedAt)));
    return ok(items);
  });

  routes.set('POST actual-observation/create', async (input) => {
    const { body } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const shift = str(b.shift);
    const area = str(b.area);
    const observer = str(b.observer);
    const observedAt = str(b.observedAt);
    const content = str(b.content);
    const riskLevel = str(b.riskLevel);
    const handoverNote = str(b.handoverNote) ?? '';
    const requestId = str(b.requestId);
    if (!shift || !SHIFTS.includes(shift as ShiftCode)) throw pageFail('INVALID_INPUT', `shift 非法：${String(shift)}`);
    if (!area) throw pageFail('INVALID_INPUT', 'area 不能为空');
    if (!observer) throw pageFail('INVALID_INPUT', 'observer 不能为空');
    if (!observedAt) throw pageFail('INVALID_INPUT', 'observedAt 不能为空');
    if (!content) throw pageFail('INVALID_INPUT', 'content 不能为空');
    if (!riskLevel || !RISKS.includes(riskLevel as RiskLevel)) throw pageFail('INVALID_INPUT', `riskLevel 非法：${String(riskLevel)}`);
    if (!requestId) throw pageFail('INVALID_INPUT', 'requestId 不能为空（幂等键）');

    const s = storeOf(pool);
    const idem = await s.get<{ response: ObservationItem }>(KIND_IDEM_CREATE, requestId);
    if (idem !== undefined) return ok(idem.doc.response);

    const doc: ObservationItem = {
      id: `OBS-${requestId}`, shift: shift as ShiftCode, area, observer, observedAt,
      content, riskLevel: riskLevel as RiskLevel, handoverNote,
    };
    await s.insert(KIND_ACTUAL_OBSERVATION, doc.id, doc);
    await s.put(KIND_IDEM_CREATE, requestId, { response: doc });
    return ok(doc);
  });

  return routes;
}
