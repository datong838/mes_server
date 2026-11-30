import { describe, expect, it } from 'vitest';
import {
  createResolveAvailabilityHandler,
  isResolveAvailabilityError,
  type ResolveAvailabilityQuery,
  type SamplingCollectionRecord,
  type SamplingCollectionRepo,
} from './quality.samplingCollection.resolveAvailability.handler.js';

function makeRecord(overrides: Partial<SamplingCollectionRecord> = {}): SamplingCollectionRecord {
  return {
    id: 'col-1',
    tenantId: 'tenant-1',
    code: 'SC-0001',
    status: 'approved',
    samplePointId: 'sp-1',
    collectorId: 'user-1',
    scheduledAt: '2024-05-01T08:00:00.000Z',
    version: 3,
    ...overrides,
  };
}

function makeRepo(record: SamplingCollectionRecord | null): SamplingCollectionRepo {
  return {
    async findById(tenantId: string, collectionId: string) {
      if (record == null) return null;
      if (record.tenantId !== tenantId || record.id !== collectionId) return null;
      return record;
    },
  };
}

const fixedNow = () => new Date('2024-06-01T00:00:00.000Z');

const baseQuery: ResolveAvailabilityQuery = {
  tenantId: 'tenant-1',
  collectionId: 'col-1',
};

describe('quality.samplingCollection.resolveAvailability', () => {
  it('returns available result for an approved collection with collector', async () => {
    const handler = createResolveAvailabilityHandler({
      repo: makeRepo(makeRecord()),
      now: fixedNow,
    });

    const result = await handler(baseQuery);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.collectionId).toBe('col-1');
      expect(result.data.tenantId).toBe('tenant-1');
      expect(result.data.available).toBe(true);
      expect(result.data.reason).toBeNull();
      expect(result.data.status).toBe('approved');
      expect(result.data.resolvedAt).toBe('2024-06-01T00:00:00.000Z');
      expect(result.data.version).toBe(3);
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = createResolveAvailabilityHandler({
      repo: makeRepo(makeRecord()),
      now: fixedNow,
    });

    const missingTenant = await handler({ tenantId: '', collectionId: 'col-1' });
    expect(missingTenant.ok).toBe(false);
    if (isResolveAvailabilityError(missingTenant)) {
      expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');
    }

    const badDate = await handler({
      tenantId: 'tenant-1',
      collectionId: 'col-1',
      requestedAt: 'not-a-date',
    });
    expect(badDate.ok).toBe(false);
    if (isResolveAvailabilityError(badDate)) {
      expect(badDate.error.code).toBe('INVALID_ARGUMENT');
    }

    const badSamplePoint = await handler({
      tenantId: 'tenant-1',
      collectionId: 'col-1',
      samplePointId: '   ',
    });
    expect(badSamplePoint.ok).toBe(false);
    if (isResolveAvailabilityError(badSamplePoint)) {
      expect(badSamplePoint.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated identical submissions', async () => {
    const handler = createResolveAvailabilityHandler({
      repo: makeRepo(makeRecord()),
      now: fixedNow,
    });

    const first = await handler(baseQuery);
    const second = await handler(baseQuery);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
  });

  it('returns NOT_FOUND when collection does not exist', async () => {
    const handler = createResolveAvailabilityHandler({
      repo: makeRepo(null),
      now: fixedNow,
    });

    const result = await handler(baseQuery);

    expect(result.ok).toBe(false);
    if (isResolveAvailabilityError(result)) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('marks unavailable when status is closed or collector missing', async () => {
    const closedHandler = createResolveAvailabilityHandler({
      repo: makeRepo(makeRecord({ status: 'closed' })),
      now: fixedNow,
    });
    const closed = await closedHandler(baseQuery);
    expect(closed.ok).toBe(true);
    if (closed.ok) {
      expect(closed.data.available).toBe(false);
      expect(closed.data.reason).toBe('STATUS_CLOSED');
    }

    const noCollectorHandler = createResolveAvailabilityHandler({
      repo: makeRepo(makeRecord({ collectorId: null })),
      now: fixedNow,
    });
    const noCollector = await noCollectorHandler(baseQuery);
    expect(noCollector.ok).toBe(true);
    if (noCollector.ok) {
      expect(noCollector.data.available).toBe(false);
      expect(noCollector.data.reason).toBe('NO_COLLECTOR_ASSIGNED');
    }
  });
});
