import { randomUUID } from 'node:crypto';

export type ReviewDecision = 'approve' | 'reject' | 'request_changes';

export interface ReviewDraftBundleRequest {
  bundleId: string;
  reviewerId: string;
  decision: ReviewDecision;
  comment?: string;
  idempotencyKey: string;
}

export interface ReviewDraftBundleResponse {
  reviewId: string;
  bundleId: string;
  reviewerId: string;
  decision: ReviewDecision;
  comment: string | null;
  status: 'approved' | 'rejected' | 'changes_requested';
  reviewedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BUNDLE_NOT_FOUND'
  | 'BUNDLE_NOT_REVIEWABLE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftBundleRecord {
  bundleId: string;
  status: 'draft' | 'in_review' | 'approved' | 'rejected' | 'changes_requested';
  revision: number;
}

export interface ReviewRecord {
  reviewId: string;
  bundleId: string;
  reviewerId: string;
  decision: ReviewDecision;
  comment: string | null;
  status: 'approved' | 'rejected' | 'changes_requested';
  reviewedAt: string;
  idempotencyKey: string;
}

export interface EngineeringRepo {
  findBundle(bundleId: string): Promise<DraftBundleRecord | null>;
  findReviewByIdempotencyKey(idempotencyKey: string): Promise<ReviewRecord | null>;
  saveReview(record: ReviewRecord): Promise<void>;
  updateBundleStatus(
    bundleId: string,
    status: DraftBundleRecord['status'],
    revision: number,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: EngineeringRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const DECISIONS: readonly ReviewDecision[] = ['approve', 'reject', 'request_changes'];

const DECISION_TO_STATUS: Record<ReviewDecision, ReviewRecord['status']> = {
  approve: 'approved',
  reject: 'rejected',
  request_changes: 'changes_requested',
};

const REVIEWABLE_STATUSES: ReadonlyArray<DraftBundleRecord['status']> = [
  'draft',
  'in_review',
  'changes_requested',
];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ReviewDraftBundleRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.bundleId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'bundleId is required', details: { field: 'bundleId' } },
    };
  }
  if (!isNonEmptyString(raw.reviewerId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reviewerId is required', details: { field: 'reviewerId' } },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (typeof raw.decision !== 'string' || !DECISIONS.includes(raw.decision as ReviewDecision)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `decision must be one of ${DECISIONS.join(', ')}`,
        details: { field: 'decision' },
      },
    };
  }
  if (raw.comment !== undefined && raw.comment !== null && typeof raw.comment !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'comment must be a string', details: { field: 'comment' } },
    };
  }
  if (typeof raw.comment === 'string' && raw.comment.length > 4000) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'comment exceeds 4000 characters',
        details: { field: 'comment' },
      },
    };
  }

  const comment =
    typeof raw.comment === 'string' && raw.comment.trim().length > 0 ? raw.comment.trim() : null;

  return {
    ok: true,
    value: {
      bundleId: raw.bundleId.trim(),
      reviewerId: raw.reviewerId.trim(),
      decision: raw.decision as ReviewDecision,
      comment: comment ?? undefined,
      idempotencyKey: raw.idempotencyKey.trim(),
    },
  };
}

function toResponse(record: ReviewRecord, idempotentReplay: boolean): ReviewDraftBundleResponse {
  return {
    reviewId: record.reviewId,
    bundleId: record.bundleId,
    reviewerId: record.reviewerId,
    decision: record.decision,
    comment: record.comment,
    status: record.status,
    reviewedAt: record.reviewedAt,
    idempotentReplay,
  };
}

export function createReviewDraftBundleHandler(
  deps: HandlerDeps,
): (input: unknown) => Promise<HandlerResult<ReviewDraftBundleResponse>> {
  const clock: Clock = deps.clock ?? { now: () => new Date() };
  const idGen: IdGenerator = deps.idGen ?? { next: () => randomUUID() };

  return async function reviewDraftBundle(
    input: unknown,
  ): Promise<HandlerResult<ReviewDraftBundleResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    const existing = await deps.repo.findReviewByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (existing.bundleId !== req.bundleId || existing.reviewerId !== req.reviewerId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different review request',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: toResponse(existing, true) };
    }

    const bundle = await deps.repo.findBundle(req.bundleId);
    if (!bundle) {
      return {
        ok: false,
        error: {
          code: 'BUNDLE_NOT_FOUND',
          message: `draft bundle ${req.bundleId} not found`,
          details: { bundleId: req.bundleId },
        },
      };
    }
    if (!REVIEWABLE_STATUSES.includes(bundle.status)) {
      return {
        ok: false,
        error: {
          code: 'BUNDLE_NOT_REVIEWABLE',
          message: `draft bundle ${req.bundleId} is not reviewable in status ${bundle.status}`,
          details: { bundleId: req.bundleId, status: bundle.status },
        },
      };
    }

    const status = DECISION_TO_STATUS[req.decision];
    const record: ReviewRecord = {
      reviewId: idGen.next(),
      bundleId: req.bundleId,
      reviewerId: req.reviewerId,
      decision: req.decision,
      comment: req.comment ?? null,
      status,
      reviewedAt: clock.now().toISOString(),
      idempotencyKey: req.idempotencyKey,
    };

    await deps.repo.saveReview(record);
    await deps.repo.updateBundleStatus(req.bundleId, status, bundle.revision + 1);

    return { ok: true, value: toResponse(record, false) };
  };
}
