import { describe, expect, it } from 'vitest';
import {
  InMemoryReleaseOrderRepo,
  createReleaseOrderHandler,
  isPurchaseError,
  releaseOrder,
  validateReleaseOrderRequest,
  type ReleaseOrderDeps,
  type ReleaseOrderRequest,
} from './purchase.releaseOrder.handler.js';

function makeDeps(): ReleaseOrderDeps {
  let seq = 0;
  return {
    repo: new InMemoryReleaseOrderRepo(),
    newId: () => `id-${(seq += 1)}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function validBody(overrides: Partial<ReleaseOrderRequest> = {}): ReleaseOrderRequest {
  return {
    orderNo: 'PO-2024-0001',
    supplierCode: 'SUP-001',
    items: [
      { lineNo: 1, materialCode: 'MAT-A', quantity: 10, unit: 'PCS' },
      { lineNo: 2, materialCode: 'MAT-B', quantity: 5.5, unit: 'KG' },
    ],
    remark: 'urgent',
    idempotencyKey: 'key-1',
    ...overrides,
  };
}

describe('purchase.releaseOrder handler', () => {
  it('creates a release order on the happy path', async () => {
    const deps = makeDeps();
    const result = await releaseOrder(deps, validBody());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.orderNo).toBe('PO-2024-0001');
    expect(result.data.status).toBe('RELEASED');
    expect(result.data.itemCount).toBe(2);
    expect(result.data.totalQuantity).toBeCloseTo(15.5);
    expect(result.data.idempotentReplay).toBe(false);
    expect(result.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const bad = await releaseOrder(deps, { orderNo: '', supplierCode: 'SUP-001', items: [] });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await releaseOrder(deps, null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const badItem = await releaseOrder(deps, {
      orderNo: 'PO-1',
      supplierCode: 'SUP-001',
      items: [{ lineNo: 0, materialCode: 'MAT-A', quantity: -1, unit: 'PCS' }],
    });
    expect(badItem.ok).toBe(false);
    if (badItem.ok) return;
    expect(badItem.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const deps = makeDeps();
    const first = await releaseOrder(deps, validBody());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await releaseOrder(deps, validBody());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.id).toBe(first.data.id);
    expect(second.data.idempotentReplay).toBe(true);
  });

  it('rejects duplicate orderNo without idempotency key', async () => {
    const deps = makeDeps();
    const first = await releaseOrder(deps, validBody({ idempotencyKey: null }));
    expect(first.ok).toBe(true);

    const second = await releaseOrder(deps, validBody({ idempotencyKey: null }));
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('DUPLICATE_ORDER');
  });

  it('validates request shape and exposes typed errors', () => {
    const parsed = validateReleaseOrderRequest(validBody());
    expect(isPurchaseError(parsed)).toBe(false);
    if (isPurchaseError(parsed)) return;
    expect(parsed.items).toHaveLength(2);
    expect(parsed.idempotencyKey).toBe('key-1');

    const err = validateReleaseOrderRequest({ orderNo: 'PO-1', supplierCode: 'S', items: 'nope' });
    expect(isPurchaseError(err)).toBe(true);
  });

  it('wraps the handler factory correctly', async () => {
    const handler = createReleaseOrderHandler(makeDeps());
    const result = await handler(validBody({ orderNo: 'PO-2024-9999' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.orderNo).toBe('PO-2024-9999');
  });
});
