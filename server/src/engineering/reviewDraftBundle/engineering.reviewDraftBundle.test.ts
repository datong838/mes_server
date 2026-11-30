import { describe, expect, it } from 'vitest';
import {
  createReviewDraftBundleHandler,
  type DraftBundleRecord,
  type EngineeringRepo,
  type ReviewRecord,
} from './engineering.reviewDraftBundle.handler.js';

interface FakeState {
  bundles: Map<string, DraftBundleRecord>;
  reviews: ReviewRecord[];
}

function createFakeRepo(state: FakeState): EngineeringRepo {
  return {
    async findBundle(bundleId: string): Promise<DraftBundleRecord | null> {
      return state.bundles.get(bundleId) ?? null;
    },
    async findReviewByIdempotencyKey(idempotencyKey: string): Promise<ReviewRecord | null> {
      return state.reviews.find((r) => r.idempotencyKey === idempotencyKey) ?? null;
    },
    async saveReview(record: ReviewRecord): Promise<void> {
      state.reviews.push(record);
    },
    async updateBundleStatus(
      bundleId: string,
      status: DraftBundleRecord['status'],
      revision: number,
    ): Promise<void> {
      const bundle = state.bundles.get(bundleId);
      if (!bundle) {
        throw new Error(`bundle ${bundleId} missing during update`);
      }
      state.bundles.set(bundleId, { ...bundle, status, revision });
    },
  };
}

function setup(): {
  state: FakeState;
  handler: ReturnType<typeof createReviewDraftBundleHandler>;
} {
  const state: FakeState = {
    bundles: new Map<string, DraftBundleRecord>([
      ['bundle-1', { bundleId: 'bundle-1', status: 'in_review', revision: 3 }],
      ['bundle-2', { bundleId: 'bundle-2', status: 'approved', revision: 7 }],
    ]),
    reviews: [],
  };
  let seq = 0;
  const handler = createReviewDraftBundleHandler({
    repo: createFakeRepo(state),
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    idGen: { next: () => `review-${++seq}` },
  });
  return { state, handler };
}

describe('engineering.reviewDraftBundle', () => {
  it('approves a reviewable draft bundle (happy path)', async () => {
    const { state, handler } = setup();
    const result = await handler({
      bundleId: 'bundle-1',
      reviewerId: 'user-42',
      decision: 'approve',
      comment: '  looks good  ',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      reviewId: 'review-1',
      bundleId: 'bundle-1',
      reviewerId: 'user-42',
      decision: 'approve',
      comment: 'looks good',
      status: 'approved',
      reviewedAt: '2024-05-01T10:00:00.000Z',
      idempotentReplay: false,
    });
    expect(state.reviews).toHaveLength(1);
    expect(state.bundles.get('bundle-1')).toMatchObject({ status: 'approved', revision: 4 });
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { state, handler } = setup();

    const missingDecision = await handler({
      bundleId: 'bundle-1',
      reviewerId: 'user-42',
      idempotencyKey: 'idem-x',
    });
    expect(missingDecision.ok).toBe(false);
    if (!missingDecision.ok) {
      expect(missingDecision.error.code).toBe('INVALID_ARGUMENT');
      expect(missingDecision.error.details).toMatchObject({ field: 'decision' });
    }

    const badDecision = await handler({
      bundleId: 'bundle-1',
      reviewerId: 'user-42',
      decision: 'merge',
      idempotencyKey: 'idem-y',
    });
    expect(badDecision.ok).toBe(false);
    if (!badDecision.ok) {
      expect(badDecision.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    expect(state.reviews).toHaveLength(0);
  });

  it('is idempotent on repeated submission with the same idempotencyKey', async () => {
    const { state, handler } = setup();
    const payload = {
      bundleId: 'bundle-1',
      reviewerId: 'user-42',
      decision: 'request_changes' as const,
      comment: 'please fix lint',
      idempotencyKey: 'idem-dup',
    };

    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.reviewId).toBe(first.value.reviewId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(first.value.idempotentReplay).toBe(false);
    expect(state.reviews).toHaveLength(1);
    expect(state.bundles.get('bundle-1')).toMatchObject({
      status: 'changes_requested',
      revision: 4,
    });
  });

  it('returns BUNDLE_NOT_FOUND and BUNDLE_NOT_REVIEWABLE for invalid targets', async () => {
    const { handler } = setup();

    const missing = await handler({
      bundleId: 'bundle-404',
      reviewerId: 'user-42',
      decision: 'approve',
      idempotencyKey: 'idem-404',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('BUNDLE_NOT_FOUND');
    }

    const notReviewable = await handler({
      bundleId: 'bundle-2',
      reviewerId: 'user-42',
      decision: 'approve',
      idempotencyKey: 'idem-2',
    });
    expect(notReviewable.ok).toBe(false);
    if (!notReviewable.ok) {
      expect(notReviewable.error.code).toBe('BUNDLE_NOT_REVIEWABLE');
    }
  });

  it('returns IDEMPOTENCY_CONFLICT when key is reused for a different bundle', async () => {
    const { handler } = setup();
    const first = await handler({
      bundleId: 'bundle-1',
      reviewerId: 'user-42',
      decision: 'approve',
      idempotencyKey: 'idem-shared',
    });
    expect(first.ok).toBe(true);

    const conflict = await handler({
      bundleId: 'bundle-2',
      reviewerId: 'user-42',
      decision: 'approve',
      idempotencyKey: 'idem-shared',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
