import { createHash } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'INTERNAL';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface ApproveNoticeRequest {
  noticeId: string;
  approverId: string;
  decision: 'APPROVE' | 'REJECT';
  comment?: string;
  idempotencyKey: string;
}

export interface ApproveNoticeResponse {
  noticeId: string;
  status: 'APPROVED' | 'REJECTED';
  approverId: string;
  approvedAt: string;
  idempotencyKey: string;
}

export interface NoticeRecord {
  noticeId: string;
  tenantId: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  approverId: string | null;
  approvedAt: string | null;
}

export interface ApprovalRecord {
  noticeId: string;
  idempotencyKey: string;
  approverId: string;
  decision: 'APPROVE' | 'REJECT';
  comment: string | null;
  approvedAt: string;
}

export interface DeliveryRepo {
  findNotice(noticeId: string): Promise<NoticeRecord | null>;
  findApprovalByIdempotencyKey(
    noticeId: string,
    idempotencyKey: string,
  ): Promise<ApprovalRecord | null>;
  applyApproval(input: {
    noticeId: string;
    approverId: string;
    decision: 'APPROVE' | 'REJECT';
    comment: string | null;
    idempotencyKey: string;
    approvedAt: string;
  }): Promise<ApprovalRecord>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: DeliveryRepo;
  clock?: Clock;
}

const NOTICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const APPROVER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_COMMENT_LEN = 2000;

function fail(code: ApiErrorCode, message: string, details?: Record<string, unknown>): ApiResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(raw: unknown): ApiResult<ApproveNoticeRequest> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const { noticeId, approverId, decision, comment, idempotencyKey } = raw;

  if (typeof noticeId !== 'string' || !NOTICE_ID_RE.test(noticeId)) {
    return fail('INVALID_ARGUMENT', 'noticeId is invalid', { field: 'noticeId' });
  }
  if (typeof approverId !== 'string' || !APPROVER_ID_RE.test(approverId)) {
    return fail('INVALID_ARGUMENT', 'approverId is invalid', { field: 'approverId' });
  }
  if (decision !== 'APPROVE' && decision !== 'REJECT') {
    return fail('INVALID_ARGUMENT', 'decision must be APPROVE or REJECT', { field: 'decision' });
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is invalid', { field: 'idempotencyKey' });
  }
  if (comment !== undefined && comment !== null) {
    if (typeof comment !== 'string') {
      return fail('INVALID_ARGUMENT', 'comment must be a string', { field: 'comment' });
    }
    if (comment.length > MAX_COMMENT_LEN) {
      return fail('INVALID_ARGUMENT', 'comment is too long', { field: 'comment', max: MAX_COMMENT_LEN });
    }
  }

  const normalizedComment =
    typeof comment === 'string' && comment.trim().length > 0 ? comment.trim() : undefined;

  return {
    ok: true,
    data: {
      noticeId,
      approverId,
      decision,
      idempotencyKey,
      ...(normalizedComment !== undefined ? { comment: normalizedComment } : {}),
    },
  };
}

function toResponse(record: ApprovalRecord): ApproveNoticeResponse {
  return {
    noticeId: record.noticeId,
    status: record.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
    approverId: record.approverId,
    approvedAt: record.approvedAt,
    idempotencyKey: record.idempotencyKey,
  };
}

const defaultClock: Clock = { now: () => new Date() };

export function createApproveNoticeHandler(deps: HandlerDeps) {
  const clock = deps.clock ?? defaultClock;

  return async function approveNotice(raw: unknown): Promise<ApiResult<ApproveNoticeResponse>> {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;

    try {
      const notice = await deps.repo.findNotice(req.noticeId);
      if (!notice) {
        return fail('NOT_FOUND', 'notice not found', { noticeId: req.noticeId });
      }

      const existing = await deps.repo.findApprovalByIdempotencyKey(
        req.noticeId,
        req.idempotencyKey,
      );
      if (existing) {
        if (existing.approverId !== req.approverId || existing.decision !== req.decision) {
          return fail('CONFLICT', 'idempotencyKey reused with different payload', {
            idempotencyKey: req.idempotencyKey,
          });
        }
        return { ok: true, data: toResponse(existing) };
      }

      if (notice.status !== 'PENDING') {
        return fail('CONFLICT', 'notice already decided', {
          noticeId: req.noticeId,
          status: notice.status,
        });
      }

      const approvedAt = clock.now().toISOString();
      const record = await deps.repo.applyApproval({
        noticeId: req.noticeId,
        approverId: req.approverId,
        decision: req.decision,
        comment: req.comment ?? null,
        idempotencyKey: req.idempotencyKey,
        approvedAt,
      });

      return { ok: true, data: toResponse(record) };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL', 'failed to approve notice', { cause: message });
    }
  };
}

export function computeRequestFingerprint(req: ApproveNoticeRequest): string {
  const payload = JSON.stringify({
    noticeId: req.noticeId,
    approverId: req.approverId,
    decision: req.decision,
    comment: req.comment ?? null,
  });
  return createHash('sha256').update(payload).digest('hex');
}
