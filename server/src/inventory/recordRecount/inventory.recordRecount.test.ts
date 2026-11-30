import { describe, expect, it } from 'vitest';
import {
  InMemoryInventoryRepo,
  createRecordRecountHandler,
  type RecordRecountRequest,
} from './inventory.recordRecount.handler.js';

function buildRepo(): InMemoryInventoryRepo {
  const repo = new InMemoryInventoryRepo();
  repo.addWarehouse('WH-1', ['SKU-A', 'SKU-B']);
  repo.setSystemQty('WH-1', 'SKU-A', 'DEFAULT', 10);
  repo.setSystemQty('WH-1', 'SKU-B', 'DEFAULT', 5);
  return repo;
}

function buildRequest(overrides: Partial<RecordRecountRequest> = {}): RecordRecountRequest {
  return {
    recountId: 'RC-001',
    warehouseId: 'WH-1',
    operatorId: 'OP-1',
    idempotencyKey: 'idem-001',
    lines: [
      { sku: 'SKU-A', countedQty: 8 },
      { sku: 'SKU-B', countedQty: 5 },
    ],
    ...overrides,
  };
}

describe('inventory.recordRecount', () => {
  it('records a recount and computes variance (happy path)', async () => {
    const handler = createRecordRecountHandler(buildRepo());
    const result = await handler(buildRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('RECORDED');
    expect(result.data.recountId).toBe('RC-001');
    expect(result.data.lines).toHaveLength(2);
    expect(result.data.lines[0]).toMatchObject({
      sku: 'SKU-A',
      location: 'DEFAULT',
      countedQty: 8,
      systemQty: 10,
      variance: -2,
    });
    expect(result.data.totalVariance).toBe(-2);
  });

  it('rejects invalid arguments', async () => {
    const handler = createRecordRecountHandler(buildRepo());

    const missingLines = await handler({ ...buildRequest(), lines: [] });
    expect(missingLines.ok).toBe(false);
    if (!missingLines.ok) expect(missingLines.code).toBe('INVALID_ARGUMENT');

    const badQty = await handler(
      buildRequest({ lines: [{ sku: 'SKU-A', countedQty: -1 }] }),
    );
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) expect(badQty.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const repo = buildRepo();
    const handler = createRecordRecountHandler(repo);

    const first = await handler(buildRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(buildRequest({ recountId: 'RC-002' }));
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.recountId).toBe(first.data.recountId);
    expect(second.data.recordedAt).toBe(first.data.recordedAt);
    expect(second.data.totalVariance).toBe(first.data.totalVariance);
  });

  it('returns WAREHOUSE_NOT_FOUND for unknown warehouse', async () => {
    const handler = createRecordRecountHandler(buildRepo());
    const result = await handler(buildRequest({ warehouseId: 'WH-X' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('WAREHOUSE_NOT_FOUND');
  });

  it('returns SKU_NOT_FOUND for unknown sku', async () => {
    const handler = createRecordRecountHandler(buildRepo());
    const result = await handler(
      buildRequest({ lines: [{ sku: 'SKU-Z', countedQty: 1 }] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('SKU_NOT_FOUND');
  });
});
