import { describe, expect, it } from 'vitest';
import {
  closeOrderHandler,
  createInMemoryDeps,
  validateCloseOrderRequest,
  type MaintenanceOrderRecord,
} from './maintenance.closeOrder.handler.js';

function seedOrder(overrides: Partial<MaintenanceOrderRecord> = {}): MaintenanceOrderRecord {
  return {
    orderId: 'ORD-1',
    tenantId: 'TEN-1',
    status: 'OPEN',
    closedAt: null,
    closeReason: null,
    version: 1,
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'TEN-1',
    orderId: 'ORD-1',
    closeReason: 'work completed',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('maintenance.closeOrder handler', () => {
  it('closes an open order successfully', async () => {
    const deps = createInMemoryDeps([seedOrder()]);
    const result = await closeOrderHandler(validRequest(), deps);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.orderId).toBe('ORD-1');
      expect(result.data.status).toBe('CLOSED');
      expect(result.data.closeReason).toBe('work completed');
      expect(result.data.version).toBe(2);
      expect(result.data.idempotentReplay).toBe(false);
      expect(result.data.closedAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });

  it('rejects invalid parameters', async () => {
    const deps = createInMemoryDeps([seedOrder()]);
    const missing = await closeOrderHandler({ tenantId: 'TEN-1' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await closeOrderHandler(validRequest({ expectedVersion: -1 }), deps);
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = validateCloseOrderRequest('nope');
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = createInMemoryDeps([seedOrder()]);
    const first = await closeOrderHandler(validRequest(), deps);
    expect(first.ok).toBe(true);
    const second = await closeOrderHandler(validRequest(), deps);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.idempotentReplay).toBe(true);
      expect(second.data.version).toBe(first.data.version);
      expect(second.data.closedAt).toBe(first.data.closedAt);
    }
  });

  it('returns ORDER_NOT_FOUND for unknown order', async () => {
    const deps = createInMemoryDeps([]);
    const result = await closeOrderHandler(validRequest(), deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ORDER_NOT_FOUND');
    }
  });

  it('returns ORDER_ALREADY_CLOSED for closed order', async () => {
    const deps = createInMemoryDeps([
      seedOrder({ status: 'CLOSED', closedAt: '2023-12-31T00:00:00.000Z', closeReason: 'done', version: 2 }),
    ]);
    const result = await closeOrderHandler(validRequest(), deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ORDER_ALREADY_CLOSED');
    }
  });

  it('returns VERSION_CONFLICT on stale expectedVersion', async () => {
    const deps = createInMemoryDeps([seedOrder({ version: 5 })]);
    const result = await closeOrderHandler(validRequest({ expectedVersion: 3 }), deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('VERSION_CONFLICT');
    }
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused for another order', async () => {
    const deps = createInMemoryDeps([seedOrder(), seedOrder({ orderId: 'ORD-2' })]);
    const first = await closeOrderHandler(validRequest(), deps);
    expect(first.ok).toBe(true);
    const second = await closeOrderHandler(validRequest({ orderId: 'ORD-2' }), deps);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
