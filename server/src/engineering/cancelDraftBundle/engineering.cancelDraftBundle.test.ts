import { describe, expect, it } from 'vitest';
import {
  cancelDraftBundleHandler,
  createInMemoryDeps,
  validateRequest,
  type BundleRecord,
  type Clock,
  type HandlerDeps,
} from './engineering.cancelDraftBundle.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function fixedClock(): Clock {
  return { now: () => FIXED_NOW };
}

function seedDraft(bundleId = 'bundle-1'): BundleRecord {
  return { bundleId, status: 'DRAFT', cancelledAt: null, version: 1 };
}

function depsWith(seed: BundleRecord[]): HandlerDeps {
  const base = createInMemoryDeps(seed);
  return { ...base, clock: fixedClock() };
}

const validRequest = {
  bundleId: 'bundle-1',
  operatorId: 'user-42',
  idempotencyKey: 'idem-key-0001',
  reason: 'duplicated draft',
};

describe('engineering.cancelDraftBundle', () => {
  it('cancels a DRAFT bundle on the happy path', async () => {
    const deps = depsWith([seedDraft()]);
    const result = await cancelDraftBundleHandler(validRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.bundleId).toBe('bundle-1');
    expect(result.data.status).toBe('CANCELLED');
    expect(result.data.cancelledAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await deps.bundleRepo.findById('bundle-1');
    expect(stored?.status).toBe('CANCELLED');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = depsWith([seedDraft()]);

    const missingBundle = await cancelDraftBundleHandler(
      { operatorId: 'user-42', idempotencyKey: 'idem-key-0001' },
      deps,
    );
    expect(missingBundle.ok).toBe(false);
    if (!missingBundle.ok) {
      expect(missingBundle.error.code).toBe('INVALID_ARGUMENT');
      expect(missingBundle.error.details?.field).toBe('bundleId');
    }

    const badKey = await cancelDraftBundleHandler(
      { ...validRequest, idempotencyKey: 'short' },
      deps,
    );
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.error.code).toBe('INVALID_ARGUMENT');
      expect(badKey.error.details?.field).toBe('idempotencyKey');
    }

    const notObject = await cancelDraftBundleHandler('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const direct = validateRequest({ ...validRequest, reason: 'x'.repeat(513) });
    expect(direct.ok).toBe(false);
  });

  it('is idempotent on repeated submission with the same key', async () => {
    const deps = depsWith([seedDraft()]);

    const first = await cancelDraftBundleHandler(validRequest, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotentReplay).toBe(false);

    const second = await cancelDraftBundleHandler(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.cancelledAt).toBe(first.data.cancelledAt);

    const stored = await deps.bundleRepo.findById('bundle-1');
    expect(stored?.version).toBe(2);
  });

  it('returns NOT_FOUND for unknown bundle and CONFLICT for non-draft', async () => {
    const deps = depsWith([seedDraft()]);

    const missing = await cancelDraftBundleHandler(
      { ...validRequest, bundleId: 'bundle-404' },
      deps,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
    }

    const publishedDeps = depsWith([
      { bundleId: 'bundle-2', status: 'PUBLISHED', cancelledAt: null, version: 3 },
    ]);
    const conflict = await cancelDraftBundleHandler(
      { ...validRequest, bundleId: 'bundle-2', idempotencyKey: 'idem-key-0002' },
      publishedDeps,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('CONFLICT');
    }
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = depsWith([seedDraft()]);
    const first = await cancelDraftBundleHandler(validRequest, deps);
    expect(first.ok).toBe(true);

    const reused = await cancelDraftBundleHandler(
      { ...validRequest, reason: 'different reason' },
      deps,
    );
    expect(reused.ok).toBe(false);
    if (!reused.ok) {
      expect(reused.error.code).toBe('CONFLICT');
    }
  });
});
