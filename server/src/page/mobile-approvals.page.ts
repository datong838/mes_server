/**
 * mobile-approvals.page.ts —— M4-c 第二批（M 端）：移动审批（列表 + 审批动作）。
 *
 * 前端：M 端 `mobileApprovals`
 *   GET  /api/tnet/mobile/approvals?status&page&pageSize → {items,total,page,pageSize}
 *   POST /api/tnet/mobile/approvals/action               → {id,status,idempotencyKey}
 *
 * 动作语义：approve → approved、reject → rejected；只允许从 pending 迁移，
 * 已处理过的再次动作返回 409（不静默成功）；同 idempotencyKey 重放返回首次结果。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, pageFail, readList, storeOf, str } from './page-support.js';

export const KIND_APPROVAL = 'approvalItem';
export const KIND_IDEM_ACTION = 'idempotency:page.mobileApprovals.action';

export interface PageRouteDef {
  path: string;
  method: 'GET' | 'POST';
  kind: 'command' | 'query';
}

export const MOBILE_APPROVALS_PAGES: PageRouteDef[] = [
  { path: 'mobile/approvals', method: 'GET', kind: 'query' },
  { path: 'mobile/approvals/action', method: 'POST', kind: 'command' },
];

type ApprovalStatus = 'pending' | 'approved' | 'rejected';

interface ApprovalDoc {
  id: string;
  title: string;
  applicant: string;
  submittedAt: string;
  status: ApprovalStatus;
  amount?: number;
  comment?: string;
  decidedAt?: string;
}

export function createMobileApprovalsHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET mobile/approvals', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, Math.max(1, num(query?.pageSize, 20)));
    return readList<ApprovalDoc>({
      pool, kind: KIND_APPROVAL,
      filters: [['status', str(query?.status)]],
      page, pageSize, withPaging: true,
    });
  });

  routes.set('POST mobile/approvals/action', async (input) => {
    const { body, headers } = asPageInput(input);
    const b = (body ?? {}) as Record<string, unknown>;
    const idemKey = str(b.idempotencyKey) ?? str(headers?.['idempotency-key']);
    const payload = (b.payload ?? {}) as Record<string, unknown>;
    const id = str(payload.id);
    const action = str(payload.action);
    if (!idemKey) throw pageFail('INVALID_INPUT', 'idempotencyKey 不能为空（幂等键）');
    if (!id) throw pageFail('INVALID_INPUT', 'payload.id 不能为空');
    if (action !== 'approve' && action !== 'reject') {
      throw pageFail('INVALID_INPUT', `payload.action 非法：${String(action)}`);
    }

    const s = storeOf(pool);
    const idem = await s.get<{ response: { id: string; status: ApprovalStatus; idempotencyKey: string } }>(
      KIND_IDEM_ACTION, idemKey,
    );
    if (idem !== undefined) return { ...idem.doc.response, replayed: true };

    const cur = await s.get<ApprovalDoc>(KIND_APPROVAL, id);
    if (cur === undefined) throw pageFail('NOT_FOUND', `审批单不存在：${id}`, 404);
    if (cur.doc.status !== 'pending') {
      throw pageFail('CONFLICT', `审批单已处理（${cur.doc.status}），不能重复动作`, 409);
    }

    const status: ApprovalStatus = action === 'approve' ? 'approved' : 'rejected';
    await s.put<ApprovalDoc>(KIND_APPROVAL, id, {
      ...cur.doc, status, comment: str(payload.comment), decidedAt: new Date().toISOString(),
    });
    const response = { id, status, idempotencyKey: idemKey };
    await s.put(KIND_IDEM_ACTION, idemKey, { response });
    return { ...response, replayed: false };
  });

  return routes;
}
