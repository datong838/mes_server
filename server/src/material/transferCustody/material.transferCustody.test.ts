import { describe, expect, it } from 'vitest';
import {
  InMemoryTransferCustodyRepo,
  createTransferCustodyHandler,
  isMaterialError,
  type TransferCustodyRequest,
} from './material.transferCustody.handler.js';

function makeRequest(overrides: Partial<TransferCustodyRequest> = {}): TransferCustodyRequest {
  return {
    fromLocationId: 'LOC-A',
    toLocationId: 'LOC-B',
    operatorId: 'OP-1',
    items: [{ materialId: 'MAT-1', quantity: 5, unit: 'kg' }],
    ...overrides,
  };
}

describe('material.transferCustody handler', () => {
  it('creates a custody transfer on the happy path', async () => {
    const repo = new InMemoryTransferCustodyRepo();
    let seq = 0;
    const handler = createTransferCustodyHandler({
      repo,
      newId: () => `TR-${(seq += 1)}`,
      now: () => new Date('2024-01-01T00:00:00.000Z'),
    });

    const result = await handler(makeRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.transferId).toBe('TR-1');
    expect(result.data.status).toBe('pending');
    expect(result.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.data.idempotent).toBe(false);
  });

  it('rejects invalid arguments with a typed error code', async () => {
    const repo = new InMemoryTransferCustodyRepo();
    const handler = createTransferCustodyHandler({ repo });

    const emptyItems = await handler(makeRequest({ items: [] }));
    expect(emptyItems.ok).toBe(false);
    if (emptyItems.ok) return;
    expect(isMaterialError(emptyItems.error)).toBe(true);
    expect(emptyItems.error.code).toBe('EMPTY_ITEMS');

    const badQuantity = await handler(
      makeRequest({ items: [{ materialId: 'MAT-1', quantity: 0, unit: 'kg' }] }),
    );
    expect(badQuantity.ok).toBe(false);
    if (badQuantity.ok) return;
    expect(badQuantity.error.code).toBe('INVALID_QUANTITY');

    const sameLocation = await handler(makeRequest({ toLocationId: 'LOC-A' }));
    expect(sameLocation.ok).toBe(false);
    if (sameLocation.ok) return;
    expect(sameLocation.error.code).toBe('SAME_LOCATION');

    const missingOperator = await handler(makeRequest({ operatorId: '' }));
    expect(missingOperator.ok).toBe(false);
    if (missingOperator.ok) return;
    expect(missingOperator.error.code).toBe('MISSING_FIELD');
  });

  it('is idempotent for duplicate submissions', async () => {
    const repo = new InMemoryTransferCustodyRepo();
    let seq = 0;
    const handler = createTransferCustodyHandler({
      repo,
      newId: () => `TR-${(seq += 1)}`,
      now: () => new Date('2024-02-02T00:00:00.000Z'),
    });

    const req = makeRequest({ transferId: 'TR-FIXED' });
    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.data.idempotent).toBe(false);
    expect(second.data.idempotent).toBe(true);
    expect(second.data.transferId).toBe(first.data.transferId);
    expect(second.data.createdAt).toBe(first.data.createdAt);
  });
});
