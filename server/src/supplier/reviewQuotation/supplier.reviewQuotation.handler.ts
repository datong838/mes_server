import { randomUUID } from 'node:crypto';

export type QuotationReviewDecision = 'APPROVED' | 'REJECTED';

export interface ReviewQuotationRequest {
  quotationId: string;
  decision: QuotationReviewDecision;
  reviewerId: string;
  comment?: string;
  idempotencyKey: string;
}

export interface ReviewQuotationResponse {
  quotationId: string;
  decision: QuotationReviewDecision;
  reviewerId: string;
  reviewedAt: string;
  reviewId: string;
  idempotentReplay: boolean;
}

export interface QuotationRecord {
  quotationId: string;
  supplierId: string;
  status: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
  amount: number;
  currency: string;
}

export interface ReviewRecord {
  reviewId: string;
  quotationId: string;
  decision: QuotationReviewDecision;
  reviewerId: string;
  comment: string | null;
  reviewedAt: string;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'QUOTATION_NOT_FOUND'
  | 'QUOTATION_NOT_REVIEWABLE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class SupplierError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SupplierError';
    this.code = code;
    this.details = details;
  }
}

export interface QuotationRepo {
  findById(quotationId: string): Promise<QuotationRecord | null>;
  markReviewed(quotationId: string, decision: QuotationReviewDecision): Promise<void>;
}

export interface ReviewRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReviewRecord | null>;
  insert(record: ReviewRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface ReviewQuotationDeps {
  quotationRepo: QuotationRepo;
  reviewRepo: ReviewRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const DECISIONS: readonly QuotationReviewDecision[] = ['APPROVED', 'REJECTED'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateReviewQuotationRequest(input: unknown): ReviewQuotationRequest {
  if (typeof input !== 'object' || input === null) {
    throw new SupplierError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.quotationId)) {
    throw new SupplierError('INVALID_ARGUMENT', 'quotationId is required', { field: 'quotationId' });
  }
  if (!isNonEmptyString(raw.reviewerId)) {
    throw new SupplierError('INVALID_ARGUMENT', 'reviewerId is required', { field: 'reviewerId' });
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new SupplierError('INVALID_ARGUMENT', 'idempotencyKey is required', { field: 'idempotencyKey' });
  }
  if (typeof raw.decision !== 'string' || !DECISIONS.includes(raw.decision as QuotationReviewDecision)) {
    throw new SupplierError('INVALID_ARGUMENT', 'decision must be APPROVED or REJECTED', { field: 'decision' });
  }
  if (raw.comment !== undefined && raw.comment !== null && typeof raw.comment !== 'string') {
    throw new SupplierError('INVALID_ARGUMENT', 'comment must be a string when provided', { field: 'comment' });
  }
  const comment = typeof raw.comment === 'string' ? raw.comment.trim() : undefined;
  if (comment !== undefined && comment.length > 2000) {
    throw new SupplierError('INVALID_ARGUMENT', 'comment exceeds max length 2000', { field: 'comment' });
  }

  return {
    quotationId: raw.quotationId.trim(),
    reviewerId: raw.reviewerId.trim(),
    idempotencyKey: raw.idempotencyKey.trim(),
    decision: raw.decision as QuotationReviewDecision,
    ...(comment !== undefined && comment.length > 0 ? { comment } : {}),
  };
}

export async function reviewQuotation(
  input: unknown,
  deps: ReviewQuotationDeps,
): Promise<ReviewQuotationResponse> {
  const req = validateReviewQuotationRequest(input);

  const existing = await deps.reviewRepo.findByIdempotencyKey(req.idempotencyKey);
  if (existing) {
    if (existing.quotationId !== req.quotationId || existing.decision !== req.decision) {
      throw new SupplierError('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with different payload', {
        idempotencyKey: req.idempotencyKey,
      });
    }
    return {
      quotationId: existing.quotationId,
      decision: existing.decision,
      reviewerId: existing.reviewerId,
      reviewedAt: existing.reviewedAt,
      reviewId: existing.reviewId,
      idempotentReplay: true,
    };
  }

  const quotation = await deps.quotationRepo.findById(req.quotationId);
  if (!quotation) {
    throw new SupplierError('QUOTATION_NOT_FOUND', 'quotation not found', { quotationId: req.quotationId });
  }
  if (quotation.status !== 'PENDING_REVIEW') {
    throw new SupplierError('QUOTATION_NOT_REVIEWABLE', 'quotation is not pending review', {
      quotationId: req.quotationId,
      status: quotation.status,
    });
  }

  const reviewedAt = deps.clock.now().toISOString();
  const record: ReviewRecord = {
    reviewId: deps.idGenerator.next(),
    quotationId: req.quotationId,
    decision: req.decision,
    reviewerId: req.reviewerId,
    comment: req.comment ?? null,
    reviewedAt,
    idempotencyKey: req.idempotencyKey,
  };

  await deps.reviewRepo.insert(record);
  await deps.quotationRepo.markReviewed(req.quotationId, req.decision);

  return {
    quotationId: record.quotationId,
    decision: record.decision,
    reviewerId: record.reviewerId,
    reviewedAt: record.reviewedAt,
    reviewId: record.reviewId,
    idempotentReplay: false,
  };
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handleReviewQuotation(
  input: unknown,
  deps: ReviewQuotationDeps,
): Promise<HandlerResult> {
  try {
    const result = await reviewQuotation(input, deps);
    return { status: 200, body: { ok: true, data: result } };
  } catch (err) {
    if (err instanceof SupplierError) {
      const status =
        err.code === 'INVALID_ARGUMENT'
          ? 400
          : err.code === 'QUOTATION_NOT_FOUND'
            ? 404
            : err.code === 'QUOTATION_NOT_REVIEWABLE'
              ? 409
              : err.code === 'IDEMPOTENCY_CONFLICT'
                ? 409
                : 500;
      return {
        status,
        body: { ok: false, error: { code: err.code, message: err.message, details: err.details ?? null } },
      };
    }
    return {
      status: 500,
      body: { ok: false, error: { code: 'INTERNAL_ERROR', message: 'unexpected error', details: null } },
    };
  }
}

export function createInMemoryDeps(): ReviewQuotationDeps {
  const quotations = new Map<string, QuotationRecord>();
  const reviews = new Map<string, ReviewRecord>();
  return {
    quotationRepo: {
      async findById(quotationId: string): Promise<QuotationRecord | null> {
        return quotations.get(quotationId) ?? null;
      },
      async markReviewed(quotationId: string, decision: QuotationReviewDecision): Promise<void> {
        const q = quotations.get(quotationId);
        if (q) {
          quotations.set(quotationId, { ...q, status: decision });
        }
      },
    },
    reviewRepo: {
      async findByIdempotencyKey(idempotencyKey: string): Promise<ReviewRecord | null> {
        return reviews.get(idempotencyKey) ?? null;
      },
      async insert(record: ReviewRecord): Promise<void> {
        reviews.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => randomUUID() },
  };
}
