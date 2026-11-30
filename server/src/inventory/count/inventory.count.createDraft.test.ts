import { describe, expect, it } from 'vitest';
import {
  CountService,
  InMemoryCountRepo,
  createCreateCountDraftHandler,
  validateCreateCountDraftRequest,
  type CreateCountDraftRequest,
} from './inventory.count.createDraft.handler.js';

function buildFixture() {
  const repo = new InMemoryCountRepo();
  repo.registerWarehouse({ tenantId: 't-1', warehouseId: 'wh-1' });
  let seq = 0;
  const service = new CountService({
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `id-${(seq += 1)}`,
  });
  const handler = createCreateCountDraftHandler({ service });
  return { repo, service, handler };
}

function validRequest(overrides: Partial<CreateCountDraftRequest> = {}): CreateCountDraftRequest {
  return {
    tenantId: 't-1',
    warehouseId: 'wh-1',
    idempotencyKey: 'idem-1',
    lines: [
      { skuId: 'sku-1', locationId: 'loc-1', bookQty: 10 },
      { skuId: 'sku-2', locationId: 'loc-1', bookQty: 5, countedQty: 4 },
    ],
    ...overrides,
  };
}

describe('inventory.count.createDraft', () => {
  it('creates a draft count with lines (happy path)', async () => {
    const { handler } = buildFixture();
    const result = await handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('draft');
    expect(result.data.lineCount).toBe(2);
    expect(result.data.countId).toBe('id-1');
    expect(result.data.countNo).toMatch(/^CNT-/);
    expect(result.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);
  });

  it('rejects invalid payloads with proper error codes', async () => {
    const { handler } = buildFixture();

    const missingTenant = await handler({ ...validRequest(), tenantId: '' });
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) expect(missingTenant.error.code).toBe('MISSING_TENANT');

    const emptyLines = await handler({ ...validRequest(), lines: [] });
    expect(emptyLines.ok).toBe(false);
    if (!emptyLines.ok) expect(emptyLines.error.code).toBe('EMPTY_LINES');

    const badLine = await handler({
      ...validRequest(),
      lines: [{ skuId: 'sku-1', locationId: 'loc-1', bookQty: -1 }],
    });
    expect(badLine.ok).toBe(false);
    if (!badLine.ok) expect(badLine.error.code).toBe('INVALID_LINE');

    const dupLine = await handler({
      ...validRequest(),
      lines: [
        { skuId: 'sku-1', locationId: 'loc-1', bookQty: 1 },
        { skuId: 'sku-1', locationId: 'loc-1', bookQty: 2 },
      ],
    });
    expect(dupLine.ok).toBe(false);
    if (!dupLine.ok) expect(dupLine.error.code).toBe('DUPLICATE_LINE');

    const missingKey = await handler({ ...validRequest(), idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    const unknownWarehouse = await handler({ ...validRequest(), warehouseId: 'wh-x' });
    expect(unknownWarehouse.ok).toBe(false);
    if (!unknownWarehouse.ok) expect(unknownWarehouse.error.code).toBe('WAREHOUSE_NOT_FOUND');
  });

  it('is idempotent on repeated submissions with the same key', async () => {
    const { handler } = buildFixture();
    const first = await handler(validRequest());
    const second = await handler(validRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.countId).toBe(first.data.countId);
    expect(second.data.countNo).toBe(first.data.countNo);
    expect(second.data.idempotentReplay).toBe(true);
    expect(first.data.idempotentReplay).toBe(false);
  });

  it('validates request shape directly', () => {
    const bad = validateCreateCountDraftRequest(null);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('INVALID_ARGUMENT');

    const good = validateCreateCountDraftRequest(validRequest({ countNo: 'CNT_001' }));
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.data.countNo).toBe('CNT_001');
  });
});
