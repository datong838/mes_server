import { randomUUID } from 'node:crypto';

export type ReviewDecision = 'approved' | 'rejected';

export interface ReviewApprovalRequest {
  draftId: string;
  reviewerId: string;
  decision: ReviewDecision;
  comment?: string;
  idempotencyKey: string;
}

export interface ReviewApprovalResponse {
  reviewId: string;
  draftId: string;
  reviewerId: string;
  decision: ReviewDecision;
  comment: string | null;
  status: 'recorded';
  idempotentReplay: boolean;
  reviewedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'DRAFT_NOT_REVIEWABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviewApprovalResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  draftId: string;
  status: 'draft' | 'in_review' | 'approved' | 'rejected';
}

export interface ReviewRecord {
  reviewId: string;
  draftId: string;
  reviewerId: string;
  decision: ReviewDecision;
  comment: string | null;
  idempotencyKey: string;
  reviewedAt: string;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | null>;
  updateStatus(draftId: string, status: DraftRecord['status']): Promise<void>;
}

export interface ReviewRepo {
  findByIdempotencyKey(key: string): Promise<ReviewRecord | null>;
  insert(record: ReviewRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  draftRepo: DraftRepo;
  reviewRepo: ReviewRepo;
  clock?: Clock;
}

const DECISIONS: readonly ReviewDecision[] = ['approved', 'rejected'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): { ok: true; value: ReviewApprovalRequest } | HandlerError {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(raw.reviewerId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reviewerId is required' };
  }
  if (typeof raw.decision !== 'string' || !DECISIONS.includes(raw.decision as ReviewDecision)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'decision must be approved or rejected' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (raw.comment !== undefined && raw.comment !== null && typeof raw.comment !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'comment must be a string' };
  }
  const comment = typeof raw.comment === 'string' ? raw.comment : null;
  return {
    ok: true,
    value: {
      draftId: raw.draftId.trim(),
      reviewerId: raw.reviewerId.trim(),
      decision: raw.decision as ReviewDecision,
      comment: comment ?? undefined,
      idempotencyKey: raw.idempotencyKey.trim(),
    },
  };
}

function toResponse(record: ReviewRecord, idempotentReplay: boolean): ReviewApprovalResponse {
  return {
    reviewId: record.reviewId,
    draftId: record.draftId,
    reviewerId: record.reviewerId,
    decision: record.decision,
    comment: record.comment,
    status: 'recorded',
    idempotentReplay,
    reviewedAt: record.reviewedAt,
  };
}

export function createReviewApprovalHandler(deps: HandlerDeps) {
  const clock: Clock = deps.clock ?? { now: () => new Date() };

  return async function reviewApproval(input: unknown): Promise<HandlerResult> {
    const parsed = validate(input);
    if (!('value' in parsed)) {
      return parsed;
    }
    const req = parsed.value;

    const existing = await deps.reviewRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (
        existing.draftId !== req.draftId ||
        existing.reviewerId !== req.reviewerId ||
        existing.decision !== req.decision
      ) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used with different payload',
        };
      }
      return { ok: true, data: toResponse(existing, true) };
    }

    const draft = await deps.draftRepo.findById(req.draftId);
    if (!draft) {
      return { ok: false, code: 'DRAFT_NOT_FOUND', message: `draft ${req.draftId} not found` };
    }
    if (draft.status !== 'in_review') {
      return {
        ok: false,
        code: 'DRAFT_NOT_REVIEWABLE',
        message: `draft ${req.draftId} is not in review state`,
      };
    }

    const record: ReviewRecord = {
      reviewId: randomUUID(),
      draftId: req.draftId,
      reviewerId: req.reviewerId,
      decision: req.decision,
      comment: req.comment ?? null,
      idempotencyKey: req.idempotencyKey,
      reviewedAt: clock.now().toISOString(),
    };

    await deps.reviewRepo.insert(record);
    await deps.draftRepo.updateStatus(req.draftId, req.decision === 'approved' ? 'approved' : 'rejected');

    return { ok: true, data: toResponse(record, false) };
  };
}

export type ReviewApprovalHandler = ReturnType<typeof createReviewApprovalHandler>;
