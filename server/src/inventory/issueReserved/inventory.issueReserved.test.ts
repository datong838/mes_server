import { describe, expect, it } from 'vitest';

import {
  InMemoryInventoryRepo,
  IssueReservedService,
  apiId,
  createIssueReservedHandler,
  validateIssueReservedRequest,
  type IssueReservedRequest,
  type ReservationRecord,
} from './inventory.issueReserved.handler.js';

function makeReservation(overrides: Partial<ReservationRecord> = {}): ReservationRecord {
  return {
    reservationId: 'resv-1',
    tenantId: 'tenant-1',
    warehouseId: 'wh-1',
    sku: 'sku-1',
    reservedQuantity: 10,
    issuedQuantity: 0,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<IssueReservedRequest> = {}): IssueReservedRequest {
  return {
    tenantId: 'tenant-1',
    warehouseId: 'wh-1',
    sku: 'sku-1',
    quantity: 3,
    reservationId: 'resv-1',
    idempotencyKey: 'idem-1',
    operatorId: 'op-1',
    reason: 'pick',
    ...overrides,
  };
}

function fixedDeps() {
  let counter = 0;
  return {
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => {
      counter += 1;
      return `issue-${counter}`;
    },
  };
}

describe('inventory.issueReserved', () => {
  it('exposes the api id', () => {
    expect(apiId).toBe('inventory.issueReserved');
  });

  it('issues reserved quantity on the happy path', async () => {
    const repo = new InMemoryInventoryRepo([makeReservation()]);
    const handler = createIssueReservedHandler({ repo, ...fixedDeps() });

    const result = await handler(makeRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.status).toBe('ISSUED');
    expect(result.data.issuedQuantity).toBe(3);
    expect(result.data.remainingReserved).toBe(7);
    expect(result.data.issueId).toBe('issue-1');
    expect(result.data.issuedAt).toBe('2024-01-01T00:00:00.000Z');

    const reservation = await repo.findReservation('resv-1');
    expect(reservation?.issuedQuantity).toBe(3);
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const repo = new InMemoryInventoryRepo([makeReservation()]);
    const handler = createIssueReservedHandler({ repo, ...fixedDeps() });

    const result = await handler({ ...makeRequest(), quantity: -1 });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('INVALID_INPUT');

    const nonObject = validateIssueReservedRequest('not-an-object');
    expect(nonObject.ok).toBe(false);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const repo = new InMemoryInventoryRepo([makeReservation()]);
    const handler = createIssueReservedHandler({ repo, ...fixedDeps() });

    const first = await handler(makeRequest());
    const second = await handler(makeRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('expected both successes');
    }
    expect(second.data.issueId).toBe(first.data.issueId);
    expect(second.data.remainingReserved).toBe(first.data.remainingReserved);

    const reservation = await repo.findReservation('resv-1');
    expect(reservation?.issuedQuantity).toBe(3);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const repo = new InMemoryInventoryRepo([makeReservation()]);
    const handler = createIssueReservedHandler({ repo, ...fixedDeps() });

    const first = await handler(makeRequest());
    expect(first.ok).toBe(true);

    const conflict = await handler(makeRequest({ quantity: 4 }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) {
      throw new Error('expected conflict');
    }
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports missing reservation and insufficient reserved quantity', async () => {
    const repo = new InMemoryInventoryRepo([makeReservation({ reservedQuantity: 2 })]);
    const service = new IssueReservedService({ repo, ...fixedDeps() });

    await expect(
      service.issueReserved(makeRequest({ reservationId: 'missing' })),
    ).rejects.toMatchObject({ code: 'RESERVATION_NOT_FOUND' });

    await expect(
      service.issueReserved(makeRequest({ quantity: 5 })),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_RESERVED' });
  });
});
