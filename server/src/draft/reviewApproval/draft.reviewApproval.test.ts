import { describe, it, expect, beforeEach } from 'vitest';
import {
  createReviewApprovalHandler,
  type DraftRecord,
  type ReviewRecord,
  type DraftRepo,
  type ReviewRepo,
} from './draft.reviewApproval.handler.js';

class InMemoryDraftRepo implements DraftRepo {
  private readonly drafts = new Map<string, DraftRecord>();

  seed(draft: DraftRecord): void {
    this.drafts.set(draft.draftId, { ...draft });
  }

  async findById(draftId: string): Promise<DraftRecord | null> {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : null;
  }

  async updateStatus(draftId: string, status: DraftRecord['status']): Promise<void> {
    const found = this.drafts.get(draftId);
    if (!found) {
      throw new Error(`draft ${draftId} missing during update`);
    }
    this.drafts.set(draftId, { ...found, status });
  }
}

class InMemoryReviewRepo implements ReviewRepo {
  readonly records: ReviewRecord[] = [];

  async findByIdempotencyKey(key: string): Promise<ReviewRecord | null> {
    const found = this.records.find((r) => r.idempotencyKey === key);
    return found ? { ...found } : null;
  }

  async insert(record: ReviewRecord): Promise<void> {
    this.records.push({ ...record });
  }
}

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function buildHandler() {
  const draftRepo = new InMemoryDraftRepo();
  const reviewRepo = new InMemoryReviewRepo();
  draftRepo.seed({ draftId: 'draft-1', status: 'in_review' });
  const handler = createReviewApprovalHandler({
    draftRepo,
    reviewRepo,
    clock: { now: () => FIXED_NOW },
  });
  return { handler, draftRepo, reviewRepo };
}

describe('draft.reviewApproval handler', () => {
  let ctx: ReturnType<typeof buildHandler>;

  beforeEach(() => {
    ctx = buildHandler();
  });

  it('records an approval on a draft in review', async () => {
    const result = await ctx.handler({
      draftId: 'draft-1',
      reviewerId: 'user-9',
      decision: 'approved',
      comment: 'looks good',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.draftId).toBe('draft-1');
    expect(result.data.decision).toBe('approved');
    expect(result.data.comment).toBe('looks good');
    expect(result.data.status).toBe('recorded');
    expect(result.data.idempotentReplay).toBe(false);
    expect(result.data.reviewedAt).toBe(FIXED_NOW.toISOString());
    expect(ctx.reviewRepo.records).toHaveLength(1);
    const draft = await ctx.draftRepo.findById('draft-1');
    expect(draft?.status).toBe('approved');
  });

  it('rejects invalid payloads with INVALID_ARGUMENT', async () => {
    const missingDecision = await ctx.handler({
      draftId: 'draft-1',
      reviewerId: 'user-9',
      idempotencyKey: 'idem-2',
    });
    expect(missingDecision.ok).toBe(false);
    if (missingDecision.ok) return;
    expect(missingDecision.code).toBe('INVALID_ARGUMENT');

    const badDecision = await ctx.handler({
      draftId: 'draft-1',
      reviewerId: 'user-9',
      decision: 'maybe',
      idempotencyKey: 'idem-3',
    });
    expect(badDecision.ok).toBe(false);
    if (badDecision.ok) return;
    expect(badDecision.code).toBe('INVALID_ARGUMENT');

    const notObject = await ctx.handler(null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.code).toBe('INVALID_ARGUMENT');

    expect(ctx.reviewRepo.records).toHaveLength(0);
  });

  it('replays the same idempotency key without duplicating records', async () => {
    const payload = {
      draftId: 'draft-1',
      reviewerId: 'user-9',
      decision: 'rejected' as const,
      comment: 'needs work',
      idempotencyKey: 'idem-dup',
    };

    const first = await ctx.handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await ctx.handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.reviewId).toBe(first.data.reviewId);
    expect(second.data.idempotentReplay).toBe(true);
    expect(ctx.reviewRepo.records).toHaveLength(1);
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused with different payload', async () => {
    const first = await ctx.handler({
      draftId: 'draft-1',
      reviewerId: 'user-9',
      decision: 'approved',
      idempotencyKey: 'idem-conflict',
    });
    expect(first.ok).toBe(true);

    const second = await ctx.handler({
      draftId: 'draft-1',
      reviewerId: 'user-9',
      decision: 'rejected',
      idempotencyKey: 'idem-conflict',
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns DRAFT_NOT_FOUND and DRAFT_NOT_REVIEWABLE for bad drafts', async () => {
    const missing = await ctx.handler({
      draftId: 'draft-missing',
      reviewerId: 'user-9',
      decision: 'approved',
      idempotencyKey: 'idem-missing',
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('DRAFT_NOT_FOUND');

    ctx.draftRepo.seed({ draftId: 'draft-2', status: 'draft' });
    const notReviewable = await ctx.handler({
      draftId: 'draft-2',
      reviewerId: 'user-9',
      decision: 'approved',
      idempotencyKey: 'idem-not-reviewable',
    });
    expect(notReviewable.ok).toBe(false);
    if (notReviewable.ok) return;
    expect(notReviewable.code).toBe('DRAFT_NOT_REVIEWABLE');
  });
});
