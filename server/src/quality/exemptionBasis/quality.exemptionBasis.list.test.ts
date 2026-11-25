import { describe, expect, it } from 'vitest';
import { handler } from './quality.exemptionBasis.list.handler.js';

describe('quality.exemptionBasis.list handler', () => {
  it('returns a paginated list for a valid request', async () => {
    const response = await handler({
      page: 1,
      pageSize: 3,
      sortBy: 'code',
      sortOrder: 'asc',
    });

    expect(response.ok).toBe(true);
    if (!response.ok) {
      throw new Error(response.error.message);
    }

    expect(response.resultKind).toBe('list');
    expect(response.receiptId).toBeTruthy();
    expect(response.requestId).toBeTruthy();
    expect(response.total).toBeGreaterThan(0);
    expect(response.page).toBe(1);
    expect(response.pageSize).toBe(3);
    expect(response.items.length).toBeLessThanOrEqual(3);
    expect(response.totalPages).toBe(Math.ceil(response.total / 3));
  });

  it('rejects invalid parameters with INVALID_ARGUMENT', async () => {
    const badPage = await handler({ page: 0, pageSize: 20 });

    expect(badPage.ok).toBe(false);
    if (badPage.ok) {
      throw new Error('expected failure');
    }
    expect(badPage.error.code).toBe('INVALID_ARGUMENT');
    expect(badPage.error.details?.field).toBe('page');

    const badPageSize = await handler({ page: 1, pageSize: 1000 });
    expect(badPageSize.ok).toBe(false);
    if (badPageSize.ok) {
      throw new Error('expected failure');
    }
    expect(badPageSize.error.code).toBe('INVALID_ARGUMENT');
    expect(badPageSize.error.details?.field).toBe('pageSize');

    const nonObject = await handler('not-an-object');
    expect(nonObject.ok).toBe(false);
    if (nonObject.ok) {
      throw new Error('expected failure');
    }
    expect(nonObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent when the same idempotencyKey and query are submitted twice', async () => {
    const request = {
      page: 1,
      pageSize: 2,
      status: 'active' as const,
      idempotencyKey: 'eb-list-idem-1',
    };

    const first = await handler(request);
    const second = await handler(request);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('expected successful list responses');
    }

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.requestId).toBe(first.requestId);
    expect(second.idempotencyKey).toBe('eb-list-idem-1');
    expect(second.items).toEqual(first.items);
    expect(second.total).toBe(first.total);
  });

  it('rejects reuse of an idempotencyKey with different list parameters', async () => {
    const idempotencyKey = 'eb-list-idem-conflict-1';

    const first = await handler({ page: 1, pageSize: 2, idempotencyKey });
    expect(first.ok).toBe(true);

    const second = await handler({ page: 2, pageSize: 2, idempotencyKey });
    expect(second.ok).toBe(false);
    if (second.ok) {
      throw new Error('expected failure');
    }

    expect(second.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(second.error.details?.idempotencyKey).toBe(idempotencyKey);
  });

  it('filters by status and keyword', async () => {
    const response = await handler({
      page: 1,
      pageSize: 10,
      status: 'active',
      keyword: 'vat',
    });

    expect(response.ok).toBe(true);
    if (!response.ok) {
      throw new Error(response.error.message);
    }

    expect(response.items.length).toBeGreaterThan(0);
    expect(response.items.every((item) => item.status === 'active')).toBe(true);
    expect(
      response.items.every((item) =>
        `${item.code} ${item.name} ${item.description} ${item.category}`.toLowerCase().includes('vat'),
      ),
    ).toBe(true);
  });
});
