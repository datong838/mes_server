import { describe, expect, it } from 'vitest';
import {
  closeOrder,
  createInMemoryDeps,
  createInMemoryStore,
  seedOrder,
  validateCloseOrderRequest,
  type Clock,
  type CloseOrderRequest,
  type OrderRecord,
} from './order.close.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function fixedClock(): Clock {
  return { now: () => new Date(FIXED_NOW.getTime()) };
}

function baseOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    orderId: 'ord_abc123',
    tenantId: 'tenant_1',
    status: 'CONFIRMED',
    version: 3,
    closedAt: null,
    closeReason: null,
    updatedAt: '2024-04-30T09:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<CloseOrderRequest> = {}): CloseOrderRequest {
  return {
    orderId: 'ord_abc123',
    tenantId: 'tenant_1',
    idempotencyKey: 'idem-key-0001',
    reason: 'customer requested',
    ...overrides,
  };
}

function setup(order: OrderRecord = baseOrder()) {
  const store = createInMemoryStore();
  seedOrder(store, order);
  const deps = createInMemoryDeps(store, fixedClock());
  return { store, deps };
}

describe('order.close handler', () => {
  it('closes a confirmed order and returns the new state', async () => {
    const { store, deps } = setup();
    const result = await closeOrder(baseRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('CLOSED');
    expect(result.data.version).toBe(4);
    expect(result.data.closedAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.closeReason).toBe('customer requested');
    expect(result.data.idempotentReplay).toBe(false);

    const persisted = store.orders.get('tenant_1::ord_abc123');
    expect(persisted?.status).toBe('CLOSED');
    expect(persisted?.version).toBe(4);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { deps } = setup();

    const missingKey = await closeOrder({ orderId: 'ord_abc123', tenantId: 'tenant_1' }, deps);
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const badOrderId = await closeOrder(baseRequest({ orderId: 'bad id!' }), deps);
    expect(badOrderId.ok).toBe(false);
    if (!badOrderId.ok) expect(badOrderId.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await closeOrder({ ...baseRequest(), expectedVersion: -1 }, deps);
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await closeOrder('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { store, deps } = setup();
    const req = baseRequest();

    const first = await closeOrder(req, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await closeOrder(req, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.closedAt).toBe(first.data.closedAt);
    expect(store.orders.get('tenant_1::ord_abc123')?.version).toBe(4);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const { deps } = setup();
    const first = await closeOrder(baseRequest(), deps);
    expect(first.ok).toBe(true);

    const conflicting = await closeOrder(baseRequest({ reason: 'different reason' }), deps);
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns ORDER_NOT_FOUND for unknown orders and ORDER_ALREADY_CLOSED for closed ones', async () => {
    const { deps } = setup();
    const missing = await closeOrder(baseRequest({ orderId: 'ord_missing' }), deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('ORDER_NOT_FOUND');

    const closedSetup = setup(baseOrder({ status: 'CLOSED', closedAt: '2024-04-01T00:00:00.000Z' }));
    const alreadyClosed = await closeOrder(baseRequest(), closedSetup.deps);
    expect(alreadyClosed.ok).toBe(false);
    if (!alreadyClosed.ok) expect(alreadyClosed.error.code).toBe('ORDER_ALREADY_CLOSED');
  });

  it('enforces expectedVersion optimistic concurrency', async () => {
    const { deps } = setup();
    const stale = await closeOrder({ ...baseRequest(), expectedVersion: 2 }, deps);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('VERSION_CONFLICT');

    const fresh = await closeOrder({ ...baseRequest(), expectedVersion: 3 }, deps);
    expect(fresh.ok).toBe(true);
  });

  it('validateCloseOrderRequest normalizes optional fields', () => {
    const result = validateCloseOrderRequest({
      orderId: 'ord_abc123',
      tenantId: 'tenant_1',
      idempotencyKey: 'idem-key-0002',
      reason: '',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.reason).toBeUndefined();
    expect(result.data.expectedVersion).toBeUndefined();
  });
});
