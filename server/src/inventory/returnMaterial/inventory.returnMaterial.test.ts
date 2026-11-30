import { describe, it, expect, beforeEach } from 'vitest';
import {
  createReturnMaterialHandler,
  ReturnMaterialService,
  type HandlerDeps,
  type InventoryRepo,
  type ReturnRecord,
  type StockRecord,
} from './inventory.returnMaterial.handler.js';

class InMemoryRepo implements InventoryRepo {
  stocks: StockRecord[] = [];
  returns: ReturnRecord[] = [];

  async getStock(tenantId: string, warehouseId: string, materialId: string): Promise<StockRecord | null> {
    return (
      this.stocks.find(
        (s) => s.tenantId === tenantId && s.warehouseId === warehouseId && s.materialId === materialId,
      ) ?? null
    );
  }

  async decrementStock(tenantId: string, warehouseId: string, materialId: string, quantity: number): Promise<void> {
    const stock = await this.getStock(tenantId, warehouseId, materialId);
    if (!stock) {
      throw new Error('stock not found');
    }
    stock.available -= quantity;
  }

  async findReturnByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ReturnRecord | null> {
    return this.returns.find((r) => r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) ?? null;
  }

  async insertReturn(record: ReturnRecord): Promise<void> {
    this.returns.push(record);
  }
}

function makeDeps(repo: InventoryRepo): HandlerDeps {
  let counter = 0;
  return {
    repo,
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => `ret-${++counter}` },
  };
}

const validRequest = {
  tenantId: 't-1',
  warehouseId: 'w-1',
  materialId: 'm-1',
  quantity: 5,
  reason: 'damaged packaging',
  idempotencyKey: 'idem-1',
  operatorId: 'u-1',
};

describe('inventory.returnMaterial', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
    repo.stocks.push({ tenantId: 't-1', warehouseId: 'w-1', materialId: 'm-1', available: 10 });
  });

  it('returns material on the happy path', async () => {
    const handler = createReturnMaterialHandler(makeDeps(repo));
    const result = await handler(validRequest);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.returnId).toBe('ret-1');
      expect(result.data.status).toBe('RETURNED');
      expect(result.data.quantity).toBe(5);
      expect(result.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
    }
    const stock = await repo.getStock('t-1', 'w-1', 'm-1');
    expect(stock?.available).toBe(5);
    expect(repo.returns).toHaveLength(1);
  });

  it('rejects invalid arguments', async () => {
    const handler = createReturnMaterialHandler(makeDeps(repo));
    const badQuantity = await handler({ ...validRequest, quantity: -1 });
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) {
      expect(badQuantity.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingField = await handler({ ...validRequest, materialId: '' });
    expect(missingField.ok).toBe(false);
    if (!missingField.ok) {
      expect(missingField.error.code).toBe('INVALID_ARGUMENT');
      expect(missingField.error.details?.['fields']).toContain('materialId');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent for duplicate submissions', async () => {
    const service = new ReturnMaterialService(makeDeps(repo));
    const first = await service.returnMaterial(validRequest);
    const second = await service.returnMaterial(validRequest);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.returnId).toBe(first.data.returnId);
    }
    expect(repo.returns).toHaveLength(1);
    const stock = await repo.getStock('t-1', 'w-1', 'm-1');
    expect(stock?.available).toBe(5);
  });

  it('rejects when stock is insufficient', async () => {
    const handler = createReturnMaterialHandler(makeDeps(repo));
    const result = await handler({ ...validRequest, quantity: 100 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INSUFFICIENT_STOCK');
    }
    expect(repo.returns).toHaveLength(0);
  });
});
