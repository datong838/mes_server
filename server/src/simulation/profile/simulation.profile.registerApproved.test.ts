import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createRegisterApprovedHandler,
  type ProfileRecord,
  type RegisterApprovedRequest,
} from './simulation.profile.registerApproved.handler.js';

function seedProfile(overrides: Partial<ProfileRecord> = {}): ProfileRecord {
  return {
    profileId: 'profile-1',
    status: 'pending',
    reviewedAt: null,
    reviewId: null,
    ...overrides,
  };
}

function validRequest(overrides: Partial<RegisterApprovedRequest> = {}): RegisterApprovedRequest {
  return {
    profileId: 'profile-1',
    reviewerId: 'reviewer-1',
    decision: 'approved',
    comment: 'looks good',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('simulation.profile.registerApproved', () => {
  it('approves a pending profile (happy path)', async () => {
    const deps = createInMemoryDeps([seedProfile()]);
    const handler = createRegisterApprovedHandler(deps);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.profileId).toBe('profile-1');
    expect(result.value.status).toBe('approved');
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.reviewId).toMatch(/[0-9a-f-]{36}/);
    expect(deps.store.profiles.get('profile-1')?.status).toBe('approved');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = createInMemoryDeps([seedProfile()]);
    const handler = createRegisterApprovedHandler(deps);

    const badDecision = await handler({ ...validRequest(), decision: 'maybe' });
    expect(badDecision.ok).toBe(false);
    if (!badDecision.ok) {
      expect(badDecision.error.code).toBe('INVALID_ARGUMENT');
      expect(badDecision.error.details?.field).toBe('decision');
    }

    const missingKey = await handler({ ...validRequest(), idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays the same response for duplicate submissions (idempotency)', async () => {
    const deps = createInMemoryDeps([seedProfile()]);
    const handler = createRegisterApprovedHandler(deps);

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.reviewId).toBe(first.value.reviewId);
    expect(second.value.reviewedAt).toBe(first.value.reviewedAt);
  });

  it('returns IDEMPOTENCY_CONFLICT when key is reused with different payload', async () => {
    const deps = createInMemoryDeps([seedProfile()]);
    const handler = createRegisterApprovedHandler(deps);

    await handler(validRequest());
    const conflict = await handler(validRequest({ decision: 'rejected' }));

    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('returns PROFILE_NOT_FOUND and PROFILE_ALREADY_REVIEWED for invalid states', async () => {
    const deps = createInMemoryDeps([seedProfile({ profileId: 'profile-2', status: 'approved' })]);
    const handler = createRegisterApprovedHandler(deps);

    const notFound = await handler(validRequest({ profileId: 'missing' }));
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('PROFILE_NOT_FOUND');
    }

    const already = await handler(validRequest({ profileId: 'profile-2', idempotencyKey: 'idem-2' }));
    expect(already.ok).toBe(false);
    if (!already.ok) {
      expect(already.error.code).toBe('PROFILE_ALREADY_REVIEWED');
    }
  });
});
