import { describe, expect, it } from 'vitest';
import {
  createInMemoryIdempotencyStore,
  createInMemoryOrderRepo,
  createReviseDraftHandler,
  validateInput,
  type OrderRecord,
  type ReviseDraftInput,
} from './order.reviseDraft.handler.js';

function seedOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    orderId: 'ord-1',
    tenantId: 'tenant-1',
    status: 'draft',
    version: 1,
    lines: [{ skuId: 'sku-a', quantity: 1, unitPrice: 10 }],
    remark: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function validInput(overrides: Partial<ReviseDraftInput> = {}): ReviseDraftInput {
  return {
    tenantId: 'tenant-1',
    orderId: 'ord-1',
    expectedVersion: 1,
    lines: [{ skuId: 'sku-b', quantity: 3, unitPrice: 12.5 }],
    remark: 'revised',
    requestId: 'req-1',
    ...overrides,
  };
}

function buildHandler(seed: OrderRecord[] = [seedOrder()]) {
  const repo = createInMemoryOrderRepo(seed);
  const idempotency = createInMemoryIdempotencyStore();
  const handler = createReviseDraftHandler({
    repo,
    idempotency,
    now: () => new Date('2024-02-02T03:04:05.000Z'),
  });
  return { handler, repo, idempotency };
}

describe('order.reviseDraft handler', () => {
  it('revises a draft order on the happy path', async () => {
    const { handler } = buildHandler();
    const res = await handler(validInput());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.orderId).toBe('ord-1');
    expect(res.data.version).toBe(2);
    expect(res.data.status).toBe('draft');
    expect(res.data.lines).toEqual([{ skuId: 'sku-b', quantity: 3, unitPrice: 12.5 }]);
    expect(res.data.remark).toBe('revised');
    expect(res.data.updatedAt).toBe('2024-02-02T03:04:05.000Z');
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler();

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const badLines = await handler(validInput({ lines: [] }));
    expect(badLines.ok).toBe(false);
    if (!badLines.ok) expect(badLines.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler(validInput({ expectedVersion: -1 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const badQuantity = await handler(
      validInput({ lines: [{ skuId: 'sku-b', quantity: 0, unitPrice: 1 }] }),
    );
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) expect(badQuantity.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const { handler, repo } = buildHandler();
    const first = await handler(validInput());
    expect(first.ok).toBe(true);
    const second = await handler(validInput());
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    const stored = await repo.findById('tenant-1', 'ord-1');
    expect(stored?.version).toBe(2);
  });

  it('reports version conflict when expectedVersion is stale', async () => {
    const { handler } = buildHandler();
    const res = await handler(validInput({ expectedVersion: 99 }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('VERSION_CONFLICT');
  });

  it('reports not found and not draft states', async () => {
    const { handler } = buildHandler();
    const missing = await handler(validInput({ orderId: 'ord-x' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('ORDER_NOT_FOUND');

    const { handler: confirmedHandler } = buildHandler([seedOrder({ status: 'confirmed' })]);
    const notDraft = await confirmedHandler(validInput());
    expect(notDraft.ok).toBe(false);
    if (!notDraft.ok) expect(notDraft.error.code).toBe('ORDER_NOT_DRAFT');
  });

  it('validateInput returns normalized input', () => {
    const result = validateInput({
      tenantId: 'tenant-1',
      orderId: 'ord-1',
      expectedVersion: 0,
      lines: [{ skuId: 'sku-a', quantity: 2, unitPrice: 5 }],
      requestId: 'req-9',
    });
    expect('code' in result).toBe(false);
    if ('code' in result) return;
    expect(result.remark).toBeNull();
    expect(result.lines).toHaveLength(1);
  });
});
