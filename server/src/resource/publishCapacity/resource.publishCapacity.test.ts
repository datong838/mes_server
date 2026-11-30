import { describe, expect, it } from 'vitest';
import {
  InMemoryPublishCapacityRepo,
  PublishCapacityHandler,
  PublishCapacityService,
  validatePublishCapacityRequest,
  type InMemoryCapacityRow,
  type PublishCapacityRequest,
} from './resource.publishCapacity.handler.js';

function seedRow(overrides: Partial<InMemoryCapacityRow> = {}): InMemoryCapacityRow {
  return {
    capacityId: 'cap-1',
    resourceId: 'res-1',
    tenantId: 'tenant-1',
    status: 'DRAFT',
    version: 1,
    publishedAt: null,
    ...overrides,
  };
}

function validRequest(overrides: Partial<PublishCapacityRequest> = {}): PublishCapacityRequest {
  return {
    capacityId: 'cap-1',
    resourceId: 'res-1',
    tenantId: 'tenant-1',
    expectedVersion: 1,
    operatorId: 'op-1',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

function makeHandler(seed: readonly InMemoryCapacityRow[] = [seedRow()]): PublishCapacityHandler {
  const repo = new InMemoryPublishCapacityRepo(seed);
  return new PublishCapacityHandler(repo, {
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newRequestId: () => 'req-fixed',
  });
}

describe('validatePublishCapacityRequest', () => {
  it('accepts a valid request', () => {
    const result = validatePublishCapacityRequest(validRequest());
    expect(result.ok).toBe(true);
  });

  it('rejects a non-object input', () => {
    const result = validatePublishCapacityRequest(null);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_REQUEST');
    }
  });

  it('rejects a negative expectedVersion', () => {
    const result = validatePublishCapacityRequest(validRequest({ expectedVersion: -1 }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_REQUEST');
    }
  });
});

describe('PublishCapacityService', () => {
  it('publishes a draft capacity', async () => {
    const repo = new InMemoryPublishCapacityRepo([seedRow()]);
    const service = new PublishCapacityService(repo, () => new Date('2024-01-01T00:00:00.000Z'));
    const result = await service.publish(validRequest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe('PUBLISHED');
      expect(result.data.version).toBe(2);
      expect(result.data.idempotentReplay).toBe(false);
    }
  });

  it('returns CAPACITY_NOT_FOUND for unknown capacity', async () => {
    const repo = new InMemoryPublishCapacityRepo([]);
    const service = new PublishCapacityService(repo);
    const result = await service.publish(validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CAPACITY_NOT_FOUND');
    }
  });

  it('returns VERSION_CONFLICT on stale expectedVersion', async () => {
    const repo = new InMemoryPublishCapacityRepo([seedRow({ version: 3 })]);
    const service = new PublishCapacityService(repo);
    const result = await service.publish(validRequest({ expectedVersion: 1 }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('VERSION_CONFLICT');
    }
  });
});

describe('PublishCapacityHandler', () => {
  it('handles a valid publish request', async () => {
    const handler = makeHandler();
    const envelope = await handler.handle(validRequest());
    expect(envelope.ok).toBe(true);
    expect(envelope.requestId).toBe('req-fixed');
    expect(envelope.data?.status).toBe('PUBLISHED');
  });

  it('rejects an invalid request with INVALID_REQUEST', async () => {
    const handler = makeHandler();
    const envelope = await handler.handle({ capacityId: '' });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('INVALID_REQUEST');
  });

  it('replays idempotently on duplicate submission', async () => {
    const handler = makeHandler();
    const first = await handler.handle(validRequest());
    expect(first.ok).toBe(true);
    expect(first.data?.idempotentReplay).toBe(false);

    const second = await handler.handle(validRequest());
    expect(second.ok).toBe(true);
    expect(second.data?.idempotentReplay).toBe(true);
    expect(second.data?.version).toBe(first.data?.version);
  });
});
