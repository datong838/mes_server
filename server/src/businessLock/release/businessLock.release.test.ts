import { describe, expect, it } from 'vitest';
import {
  createInMemoryRepo,
  releaseBusinessLock,
  validateReleaseRequest,
  type BusinessLockRecord,
  type Clock,
} from './businessLock.release.handler.js';

const fixedClock: Clock = { now: () => new Date('2024-01-01T00:00:00.000Z') };

function seedLock(overrides: Partial<BusinessLockRecord> = {}): BusinessLockRecord {
  return {
    lockId: 'lock-1',
    tenantId: 'tenant-1',
    resource: 'order:42',
    ownerId: 'owner-1',
    status: 'held',
    releasedAt: null,
    version: 1,
    ...overrides,
  };
}

describe('businessLock.release handler', () => {
  it('releases a held lock (normal path)', async () => {
    const repo = createInMemoryRepo([seedLock()]);
    const result = await releaseBusinessLock(
      { tenantId: 'tenant-1', lockId: 'lock-1', ownerId: 'owner-1', reason: 'done' },
      { repo, clock: fixedClock },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('released');
    expect(result.data.alreadyReleased).toBe(false);
    expect(result.data.releasedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.data.version).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const repo = createInMemoryRepo([seedLock()]);
    const missing = await releaseBusinessLock({ tenantId: 'tenant-1' }, { repo, clock: fixedClock });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badType = await releaseBusinessLock('not-an-object', { repo, clock: fixedClock });
    expect(badType.ok).toBe(false);
    if (!badType.ok) expect(badType.error.code).toBe('INVALID_ARGUMENT');

    const badReason = validateReleaseRequest({
      tenantId: 'tenant-1',
      lockId: 'lock-1',
      ownerId: 'owner-1',
      reason: 123,
    });
    expect(badReason.ok).toBe(false);
  });

  it('is idempotent on repeated submission with same key', async () => {
    const repo = createInMemoryRepo([seedLock()]);
    const payload = {
      tenantId: 'tenant-1',
      lockId: 'lock-1',
      ownerId: 'owner-1',
      idempotencyKey: 'idem-1',
    };
    const first = await releaseBusinessLock(payload, { repo, clock: fixedClock });
    const second = await releaseBusinessLock(payload, { repo, clock: fixedClock });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
      expect(second.data.version).toBe(2);
    }

    const conflict = await releaseBusinessLock(
      { ...payload, ownerId: 'owner-2' },
      { repo, clock: fixedClock },
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns LOCK_NOT_FOUND and LOCK_OWNER_MISMATCH', async () => {
    const repo = createInMemoryRepo([seedLock()]);
    const notFound = await releaseBusinessLock(
      { tenantId: 'tenant-1', lockId: 'missing', ownerId: 'owner-1' },
      { repo, clock: fixedClock },
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe('LOCK_NOT_FOUND');

    const mismatch = await releaseBusinessLock(
      { tenantId: 'tenant-1', lockId: 'lock-1', ownerId: 'other' },
      { repo, clock: fixedClock },
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe('LOCK_OWNER_MISMATCH');
  });
});
