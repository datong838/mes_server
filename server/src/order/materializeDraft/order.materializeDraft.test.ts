import { describe, expect, it } from 'vitest';
import {
  InMemoryOrderRepo,
  MaterializeDraftService,
  type MaterializeDraftRequest,
} from './order.materializeDraft.handler.js';

function makeRepo(): InMemoryOrderRepo {
  const repo = new InMemoryOrderRepo();
  repo.seedDraft({
    draftId: 'draft-1',
    orderNo: 'SO-1001',
    customerId: 'cust-1',
    items: [{ sku: 'SKU-A', quantity: 2, unitPrice: 10 }],
    status: 'draft',
  });
  return repo;
}

function makeRequest(overrides: Partial<MaterializeDraftRequest> = {}): MaterializeDraftRequest {
  return {
    draftId: 'draft-1',
    orderNo: 'SO-1001',
    customerId: 'cust-1',
    items: [
      { sku: 'SKU-A', quantity: 2, unitPrice: 10 },
      { sku: 'SKU-B', quantity: 1, unitPrice: 5.5 },
    ],
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('order.materializeDraft', () => {
  it('materializes a draft into an order (happy path)', async () => {
    const service = new MaterializeDraftService(makeRepo());
    const result = await service.materialize(makeRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('materialized');
    expect(result.value.orderNo).toBe('SO-1001');
    expect(result.value.totalAmount).toBe(25.5);
    expect(result.value.orderId.length).toBeGreaterThan(0);
  });

  it('rejects invalid arguments', async () => {
    const service = new MaterializeDraftService(makeRepo());
    const missingDraft = await service.materialize({ ...makeRequest(), draftId: '' });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) expect(missingDraft.code).toBe('INVALID_ARGUMENT');

    const badItems = await service.materialize({ ...makeRequest(), items: [] });
    expect(badItems.ok).toBe(false);
    if (!badItems.ok) expect(badItems.code).toBe('INVALID_ARGUMENT');

    const badQuantity = await service.materialize({
      ...makeRequest(),
      items: [{ sku: 'SKU-A', quantity: 0, unitPrice: 10 }],
    });
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) expect(badQuantity.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with the same key', async () => {
    const service = new MaterializeDraftService(makeRepo());
    const first = await service.materialize(makeRequest());
    const second = await service.materialize(makeRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.orderId).toBe(first.value.orderId);
    expect(second.value.totalAmount).toBe(first.value.totalAmount);
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const service = new MaterializeDraftService(makeRepo());
    const result = await service.materialize(makeRequest({ draftId: 'missing' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('DRAFT_NOT_FOUND');
  });
});
