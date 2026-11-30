import { describe, expect, it } from 'vitest';
import {
  InMemoryPublishTermsRepo,
  publishTerms,
  type ProcessPriceTermsRecord,
  type PublishTermsDeps,
  type PublishTermsRequest,
} from './processPrice.publishTerms.handler.js';

function draftRecord(overrides: Partial<ProcessPriceTermsRecord> = {}): ProcessPriceTermsRecord {
  return {
    tenantId: 'tenant-1',
    processPriceId: 'pp-1',
    termsVersion: 1,
    status: 'DRAFT',
    publishedAt: null,
    publishedBy: null,
    ...overrides,
  };
}

function validRequest(overrides: Partial<PublishTermsRequest> = {}): PublishTermsRequest {
  return {
    tenantId: 'tenant-1',
    processPriceId: 'pp-1',
    termsVersion: 1,
    idempotencyKey: 'idem-1',
    operatorId: 'user-1',
    ...overrides,
  };
}

function makeDeps(records: readonly ProcessPriceTermsRecord[] = [draftRecord()]): PublishTermsDeps {
  const fixed = new Date('2024-01-01T00:00:00.000Z');
  return {
    repo: new InMemoryPublishTermsRepo({ records }),
    now: () => fixed,
  };
}

describe('processPrice.publishTerms', () => {
  it('publishes a draft terms version successfully', async () => {
    const deps = makeDeps();
    const result = await publishTerms(validRequest(), deps);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.processPriceId).toBe('pp-1');
      expect(result.data.termsVersion).toBe(1);
      expect(result.data.status).toBe('PUBLISHED');
      expect(result.data.publishedBy).toBe('user-1');
      expect(result.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.data.replayed).toBe(false);
    }

    const stored = await deps.repo.findTerms('tenant-1', 'pp-1', 1);
    expect(stored?.status).toBe('PUBLISHED');
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const deps = makeDeps();

    const notObject = await publishTerms(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_INPUT');
    }

    const badVersion = await publishTerms({ ...validRequest(), termsVersion: 0 }, deps);
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_INPUT');
    }

    const missingKey = await publishTerms({ ...validRequest(), idempotencyKey: '' }, deps);
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_INPUT');
    }
  });

  it('replays the same idempotency key without republishing', async () => {
    const deps = makeDeps();
    const first = await publishTerms(validRequest(), deps);
    expect(first.ok).toBe(true);

    const second = await publishTerms(validRequest(), deps);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.replayed).toBe(true);
      expect(second.data.publishedAt).toBe(first.data.publishedAt);
      expect(second.data.idempotencyKey).toBe('idem-1');
    }
  });

  it('returns NOT_FOUND when terms record does not exist', async () => {
    const deps = makeDeps([]);
    const result = await publishTerms(validRequest(), deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('returns ALREADY_PUBLISHED for an already published version', async () => {
    const deps = makeDeps([
      draftRecord({ status: 'PUBLISHED', publishedAt: '2023-12-01T00:00:00.000Z', publishedBy: 'user-0' }),
    ]);
    const result = await publishTerms(validRequest(), deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ALREADY_PUBLISHED');
    }
  });
});
