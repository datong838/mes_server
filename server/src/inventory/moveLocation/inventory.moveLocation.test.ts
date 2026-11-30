import { describe, expect, it } from 'vitest';
import {
  moveLocation,
  type HandlerDeps,
  type InventoryRepo,
  type MovementRecord,
  type StockRecord,
} from './inventory.moveLocation.handler.js';

interface FakeRepo extends InventoryRepo {
  stocks: Map<string, StockRecord>;
  movements: MovementRecord[];
}

function stockKey(tenantId: string, warehouseId: string, itemId: string, locationId: string): string {
  return [tenantId, warehouseId, itemId, locationId].join('|');
}

function createRepo(initial: StockRecord[] = []): FakeRepo {
  const stocks = new Map<string, StockRecord>();
  for (const s of initial) {
    stocks.set(stockKey(s.tenantId, s.warehouseId, s.itemId, s.locationId), { ...s });
  }
  const movements: MovementRecord[] = [];
  return {
    stocks,
    movements,
    async getStock(tenantId, warehouseId, itemId, locationId) {
      const found = stocks.get(stockKey(tenantId, warehouseId, itemId, locationId));
      return found === undefined ? null : { ...found };
    },
    async upsertStock(record) {
      stocks.set(stockKey(record.tenantId, record.warehouseId, record.itemId, record.locationId), {
        ...record,
      });
    },
    async findMovementByIdempotencyKey(tenantId, idempotencyKey) {
      const found = movements.find(
        (m) => m.tenantId === tenantId && m.idempotencyKey === idempotencyKey,
      );
      return found === undefined ? null : { ...found };
    },
    async insertMovement(record) {
      movements.push({ ...record });
    },
  };
}

function createDeps(repo: InventoryRepo): HandlerDeps {
  let counter = 0;
  return {
    repo,
    newId: () => `mv-${++counter}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

const baseStock: StockRecord[] = [
  {
    tenantId: 't1',
    warehouseId: 'w1',
    itemId: 'i1',
    locationId: 'A-01',
    quantity: 10,
  },
  {
    tenantId: 't1',
    warehouseId: 'w1',
    itemId: 'i1',
    locationId: 'B-02',
    quantity: 3,
  },
];

const validRequest = {
  tenantId: 't1',
  warehouseId: 'w1',
  itemId: 'i1',
  fromLocationId: 'A-01',
  toLocationId: 'B-02',
  quantity: 4,
  reason: 'replenish',
  idempotencyKey: 'idem-1',
};

describe('inventory.moveLocation', () => {
  it('moves stock between locations on the happy path', async () => {
    const repo = createRepo(baseStock);
    const result = await moveLocation(validRequest, createDeps(repo));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.movementId).toBe('mv-1');
    expect(result.data.status).toBe('applied');
    expect(result.data.quantity).toBe(4);
    expect(result.data.reason).toBe('replenish');

    const source = await repo.getStock('t1', 'w1', 'i1', 'A-01');
    const target = await repo.getStock('t1', 'w1', 'i1', 'B-02');
    expect(source?.quantity).toBe(6);
    expect(target?.quantity).toBe(7);
    expect(repo.movements).toHaveLength(1);
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const repo = createRepo(baseStock);
    const deps = createDeps(repo);

    const missing = await moveLocation({ tenantId: 't1' }, deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_INPUT');

    const badQty = await moveLocation({ ...validRequest, quantity: -1 }, deps);
    expect(badQty.ok).toBe(false);
    if (badQty.ok) return;
    expect(badQty.error.code).toBe('INVALID_INPUT');

    const sameLocation = await moveLocation(
      { ...validRequest, toLocationId: 'A-01' },
      deps,
    );
    expect(sameLocation.ok).toBe(false);
    if (sameLocation.ok) return;
    expect(sameLocation.error.code).toBe('INVALID_INPUT');

    expect(repo.movements).toHaveLength(0);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const repo = createRepo(baseStock);
    const deps = createDeps(repo);

    const first = await moveLocation(validRequest, deps);
    const second = await moveLocation(validRequest, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.movementId).toBe(first.data.movementId);
    expect(repo.movements).toHaveLength(1);

    const source = await repo.getStock('t1', 'w1', 'i1', 'A-01');
    const target = await repo.getStock('t1', 'w1', 'i1', 'B-02');
    expect(source?.quantity).toBe(6);
    expect(target?.quantity).toBe(7);
  });

  it('reports INSUFFICIENT_STOCK when source has too little', async () => {
    const repo = createRepo(baseStock);
    const result = await moveLocation(
      { ...validRequest, quantity: 100, idempotencyKey: 'idem-2' },
      createDeps(repo),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INSUFFICIENT_STOCK');
    expect(repo.movements).toHaveLength(0);
  });
});
