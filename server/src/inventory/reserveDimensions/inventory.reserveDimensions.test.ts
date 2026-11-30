import { describe, expect, it } from 'vitest';
import {
  createInMemoryInventoryRepo,
  createInventoryService,
  inventoryReserveDimensionsHandler,
  validateReserveDimensionInput,
  type ReserveDimensionInput,
} from './inventory.reserveDimensions.handler.js';

function makeDeps(initialStock: Record<string, number> = { 'SKU-1::WH-1': 100 }) {
  const repo = createInMemoryInventoryRepo(initialStock);
  const service = createInventoryService(repo);
  return { repo, service, deps: { service } };
}

const validPayload: ReserveDimensionInput = {
  sku: 'SKU-1',
  warehouseId: 'WH-1',
  locationId: 'LOC-1',
  lotNo: 'LOT-9',
  quantity: 5,
  requestId: 'req-001',
};

describe('inventory.reserveDimensions handler', () => {
  it('reserves dimensions on the happy path', async () => {
    const { deps } = makeDeps();
    const res = await inventoryReserveDimensionsHandler(validPayload, deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.code).toBe('OK');
    expect(res.data.sku).toBe('SKU-1');
    expect(res.data.warehouseId).toBe('WH-1');
    expect(res.data.quantity).toBe(5);
    expect(res.data.status).toBe('RESERVED');
    expect(res.data.dimensions).toEqual({
      warehouse: 'WH-1',
      location: 'LOC-1',
      lot: 'LOT-9',
      sku: 'SKU-1',
    });
  });

  it('rejects invalid payloads with error codes', async () => {
    const { deps } = makeDeps();
    const missingSku = await inventoryReserveDimensionsHandler(
      { warehouseId: 'WH-1', quantity: 1 },
      deps,
    );
    expect(missingSku.ok).toBe(false);
    if (missingSku.ok) return;
    expect(missingSku.code).toBe('INVALID_ARGUMENT');

    const badQty = await inventoryReserveDimensionsHandler(
      { sku: 'SKU-1', warehouseId: 'WH-1', quantity: 0 },
      deps,
    );
    expect(badQty.ok).toBe(false);
    if (badQty.ok) return;
    expect(badQty.code).toBe('INVALID_QUANTITY');

    const nonObject = await inventoryReserveDimensionsHandler('nope', deps);
    expect(nonObject.ok).toBe(false);
    if (nonObject.ok) return;
    expect(nonObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const { deps } = makeDeps();
    const first = await inventoryReserveDimensionsHandler(validPayload, deps);
    const second = await inventoryReserveDimensionsHandler(validPayload, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.code).toBe('OK');
    expect(second.code).toBe('IDEMPOTENT_REPLAY');
    expect(second.data.reservationId).toBe(first.data.reservationId);
  });

  it('reports insufficient stock', async () => {
    const { deps } = makeDeps({ 'SKU-1::WH-1': 2 });
    const res = await inventoryReserveDimensionsHandler(validPayload, deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('INSUFFICIENT_STOCK');
  });

  it('validates dimension keys strictly', () => {
    const bad = validateReserveDimensionInput({
      sku: 'SKU-1',
      warehouseId: 'WH-1',
      quantity: 1,
      dimensions: { unknown: 'x' },
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe('INVALID_ARGUMENT');
  });
});
