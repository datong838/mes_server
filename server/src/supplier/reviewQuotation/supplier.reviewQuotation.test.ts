import { describe, expect, it, beforeEach } from 'vitest';
import {
  handleReviewQuotation,
  reviewQuotation,
  validateReviewQuotationRequest,
  SupplierError,
  type ReviewQuotationDeps,
  type QuotationRecord,
  type ReviewRecord,
} from './supplier.reviewQuotation.handler.js';

interface TestContext {
  deps: ReviewQuotationDeps;
  quotations: Map<string, QuotationRecord>;
  reviews: Map<string, ReviewRecord>;
}

function buildContext(): TestContext {
  const quotations = new Map<string, QuotationRecord>();
  const reviews = new Map<string, ReviewRecord>();
  let seq = 0;
  const deps: ReviewQuotationDeps = {
    quotationRepo: {
      async findById(id: string) {
        return quotations.get(id) ?? null;
      },
      async markReviewed(id: string, decision) {
        const q = quotations.get(id);
        if (q) quotations.set(id, { ...q, status: decision });
      },
    },
    reviewRepo: {
      async findByIdempotencyKey(key: string) {
        return reviews.get(key) ?? null;
      },
      async insert(record: ReviewRecord) {
        reviews.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    idGenerator: { next: () => `rev-${++seq}` },
  };
  return { deps, quotations, reviews };
}

function seedQuotation(ctx: TestContext, overrides: Partial<QuotationRecord> = {}): QuotationRecord {
  const record: QuotationRecord = {
    quotationId: 'q-1',
    supplierId: 's-1',
    status: 'PENDING_REVIEW',
    amount: 1000,
    currency: 'CNY',
    ...overrides,
  };
  ctx.quotations.set(record.quotationId, record);
  return record;
}

const validRequest = {
  quotationId: 'q-1',
  decision: 'APPROVED' as const,
  reviewerId: 'u-9',
  comment: 'looks good',
  idempotencyKey: 'idem-1',
};

describe('supplier.reviewQuotation', () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = buildContext();
  });

  it('approves a pending quotation on the happy path', async () => {
    seedQuotation(ctx);
    const res = await reviewQuotation(validRequest, ctx.deps);
    expect(res.quotationId).toBe('q-1');
    expect(res.decision).toBe('APPROVED');
    expect(res.reviewerId).toBe('u-9');
    expect(res.reviewId).toBe('rev-1');
    expect(res.reviewedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(res.idempotentReplay).toBe(false);
    expect(ctx.quotations.get('q-1')?.status).toBe('APPROVED');
    expect(ctx.reviews.get('idem-1')?.comment).toBe('looks good');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    expect(() => validateReviewQuotationRequest(null)).toThrow(SupplierError);
    expect(() => validateReviewQuotationRequest({})).toThrow(/quotationId/);
    expect(() =>
      validateReviewQuotationRequest({ ...validRequest, decision: 'MAYBE' }),
    ).toThrow(/decision/);
    expect(() =>
      validateReviewQuotationRequest({ ...validRequest, idempotencyKey: '   ' }),
    ).toThrow(/idempotencyKey/);

    const result = await handleReviewQuotation({ quotationId: 'q-1' }, ctx.deps);
    expect(result.status).toBe(400);
    expect((result.body.error as { code: string }).code).toBe('INVALID_ARGUMENT');
  });

  it('replays the same idempotency key without duplicating the review', async () => {
    seedQuotation(ctx);
    const first = await reviewQuotation(validRequest, ctx.deps);
    const second = await reviewQuotation(validRequest, ctx.deps);
    expect(second.idempotentReplay).toBe(true);
    expect(second.reviewId).toBe(first.reviewId);
    expect(ctx.reviews.size).toBe(1);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    seedQuotation(ctx);
    await reviewQuotation(validRequest, ctx.deps);
    await expect(
      reviewQuotation({ ...validRequest, decision: 'REJECTED' }, ctx.deps),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('returns 404 for unknown quotation and 409 for non-reviewable one', async () => {
    const missing = await handleReviewQuotation(validRequest, ctx.deps);
    expect(missing.status).toBe(404);
    expect((missing.body.error as { code: string }).code).toBe('QUOTATION_NOT_FOUND');

    seedQuotation(ctx, { status: 'APPROVED' });
    const notReviewable = await handleReviewQuotation(validRequest, ctx.deps);
    expect(notReviewable.status).toBe(409);
    expect((notReviewable.body.error as { code: string }).code).toBe('QUOTATION_NOT_REVIEWABLE');
  });
});
