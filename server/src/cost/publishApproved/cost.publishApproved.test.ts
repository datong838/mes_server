import { describe, expect, it } from 'vitest';
import {
  createPublishApprovedHandler,
  InMemoryCostRepo,
  isCostError,
  type CostRecord,
} from './cost.publishApproved.handler.js';

function approvedRecord(overrides: Partial<CostRecord> = {}): CostRecord {
  return {
    id: 'cost-1',
    tenantId: 'tenant-a',
    period: '2024-01',
    status: 'approved',
    approvedBy: 'user-1',
    approvedAt: '2024-02-01T00:00:00.000Z',
    publishedAt: null,
    version: 1,
    ...overrides,
  };
}

const fixedNow = () => new Date('2024-03-01T12:00:00.000Z');

describe('cost.publishApproved', () => {
  it('publishes an approved cost record (happy path)', async () => {
    const repo = new InMemoryCostRepo([approvedRecord()]);
    const handler = createPublishApprovedHandler({ repo, now: fixedNow });

    const result = await handler({
      tenantId: 'tenant-a',
      costId: 'cost-1',
      operatorId: 'user-2',
      comment: 'ok',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.costId).toBe('cost-1');
      expect(result.data.status).toBe('published');
      expect(result.data.publishedAt).toBe('2024-03-01T12:00:00.000Z');
      expect(result.data.version).toBe(2);
    }
    const stored = await repo.findById('tenant-a', 'cost-1');
    expect(stored?.status).toBe('published');
  });

  it('rejects invalid arguments', async () => {
    const repo = new InMemoryCostRepo([approvedRecord()]);
    const handler = createPublishApprovedHandler({ repo, now: fixedNow });

    const missing = await handler({ tenantId: 'tenant-a', costId: 'cost-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const badComment = await handler({
      tenantId: 'tenant-a',
      costId: 'cost-1',
      operatorId: 'user-2',
      comment: 42,
    });
    expect(badComment.ok).toBe(false);
    if (!badComment.ok) {
      expect(badComment.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated publish', async () => {
    const repo = new InMemoryCostRepo([approvedRecord()]);
    const handler = createPublishApprovedHandler({ repo, now: fixedNow });
    const req = { tenantId: 'tenant-a', costId: 'cost-1', operatorId: 'user-2' };

    const first = await handler(req);
    expect(first.ok).toBe(true);

    const second = await handler(req);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('IDEMPOTENT_REPLAY');
    }

    const stored = await repo.findById('tenant-a', 'cost-1');
    expect(stored?.version).toBe(2);
  });

  it('rejects non-approved state and missing record', async () => {
    const repo = new InMemoryCostRepo([approvedRecord({ status: 'draft' })]);
    const handler = createPublishApprovedHandler({ repo, now: fixedNow });

    const invalidState = await handler({
      tenantId: 'tenant-a',
      costId: 'cost-1',
      operatorId: 'user-2',
    });
    expect(invalidState.ok).toBe(false);
    if (!invalidState.ok) {
      expect(invalidState.error.code).toBe('INVALID_STATE');
    }

    const notFound = await handler({
      tenantId: 'tenant-a',
      costId: 'missing',
      operatorId: 'user-2',
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }
  });

  it('isCostError narrows correctly', () => {
    expect(isCostError({ code: 'NOT_FOUND', message: 'x' })).toBe(true);
    expect(isCostError({ foo: 1 })).toBe(false);
    expect(isCostError(null)).toBe(false);
  });
});
