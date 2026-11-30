import { describe, expect, it } from 'vitest';
import {
  createInMemoryRepos,
  createReviseDraftHandler,
  type OrderRecord,
  type ReviseDraftRequest,
} from './production.order.reviseDraft.handler.js';

function seedOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    orderId: 'ORD-1001',
    version: 1,
    productCode: 'P-001',
    quantity: 10,
    dueDate: '2025-01-31',
    remark: 'initial',
    status: 'DRAFT',
    ...overrides,
  };
}

function validRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    orderId: 'ORD-1001',
    idempotencyKey: 'idem-key-0001',
    expectedVersion: 1,
    patch: { quantity: 25 },
    ...overrides,
  };
}

function buildHandler(seed: OrderRecord[] = [seedOrder()]) {
  const repos = createInMemoryRepos(seed);
  let counter = 0;
  const handler = createReviseDraftHandler({
    orderRepo: repos.orderRepo,
    idempotencyRepo: repos.idempotencyRepo,
    newId: () => `receipt-${++counter}`,
  });
  return { handler, repos };
}

describe('production.order.reviseDraft', () => {
  it('revises a draft order on the happy path', async () => {
    const { handler, repos } = buildHandler();
    const result = await handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.orderId).toBe('ORD-1001');
    expect(result.value.version).toBe(2);
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.idempotencyKey).toBe('idem-key-0001');

    const stored = await repos.orderRepo.findById('ORD-1001');
    expect(stored?.quantity).toBe(25);
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const badOrderId = await handler(validRequest({ orderId: '' }));
    expect(badOrderId.ok).toBe(false);
    if (!badOrderId.ok) expect(badOrderId.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler(validRequest({ expectedVersion: 0 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler(validRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');

    const badQuantity = await handler(validRequest({ patch: { quantity: -3 } }));
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) expect(badQuantity.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('replays the same idempotencyKey without double-applying the patch', async () => {
    const { handler, repos } = buildHandler();
    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('replayed');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.version).toBe(first.value.version);

    const stored = await repos.orderRepo.findById('ORD-1001');
    expect(stored?.version).toBe(2);
    expect(stored?.quantity).toBe(25);
  });

  it('rejects idempotencyKey reuse with a different payload', async () => {
    const { handler } = buildHandler();
    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflict = await handler(validRequest({ patch: { quantity: 99 } }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports ORDER_NOT_FOUND and VERSION_CONFLICT', async () => {
    const { handler } = buildHandler();

    const missing = await handler(validRequest({ orderId: 'ORD-9999' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('ORDER_NOT_FOUND');

    const stale = await handler(validRequest({ expectedVersion: 7 }));
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('VERSION_CONFLICT');
  });
});
