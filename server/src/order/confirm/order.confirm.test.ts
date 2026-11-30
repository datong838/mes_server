import { describe, expect, it } from 'vitest';

import {
  InMemoryOrderRepo,
  OrderConfirmService,
  orderConfirmHandler,
  validateConfirmRequest,
  type OrderRecord,
} from './order.confirm.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: 'ord_1001',
    tenantId: 'tenant_a',
    status: 'CREATED',
    totalAmount: 19900,
    currency: 'CNY',
    version: 1,
    confirmedAt: null,
    idempotencyKey: null,
    ...overrides,
  };
}

function makeService(repo: InMemoryOrderRepo): OrderConfirmService {
  return new OrderConfirmService({ repo, now: () => FIXED_NOW });
}

const validRequest = {
  tenantId: 'tenant_a',
  orderId: 'ord_1001',
  expectedVersion: 1,
  idempotencyKey: 'idem-key-0001',
};

describe('order.confirm handler', () => {
  it('confirms a CREATED order on the happy path', async () => {
    const repo = new InMemoryOrderRepo();
    repo.seed(makeOrder());
    const service = makeService(repo);

    const result = await orderConfirmHandler({ service }, validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.orderId).toBe('ord_1001');
    expect(result.value.status).toBe('CONFIRMED');
    expect(result.value.version).toBe(2);
    expect(result.value.confirmedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant_a', 'ord_1001');
    expect(stored?.status).toBe('CONFIRMED');
    expect(stored?.idempotencyKey).toBe('idem-key-0001');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = new InMemoryOrderRepo();
    repo.seed(makeOrder());
    const service = makeService(repo);

    const badVersion = await orderConfirmHandler({ service }, { ...validRequest, expectedVersion: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
      expect(badVersion.error.details?.['field']).toBe('expectedVersion');
    }

    const badKey = await orderConfirmHandler({ service }, { ...validRequest, idempotencyKey: 'short' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.error.code).toBe('INVALID_ARGUMENT');
      expect(badKey.error.details?.['field']).toBe('idempotencyKey');
    }

    const notObject = validateConfirmRequest(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission with the same idempotency key', async () => {
    const repo = new InMemoryOrderRepo();
    repo.seed(makeOrder());
    const service = makeService(repo);

    const first = await orderConfirmHandler({ service }, validRequest);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotentReplay).toBe(false);

    const second = await orderConfirmHandler({ service }, validRequest);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(first.value.version);
    expect(second.value.confirmedAt).toBe(first.value.confirmedAt);
  });

  it('returns ORDER_NOT_FOUND for unknown order', async () => {
    const repo = new InMemoryOrderRepo();
    const service = makeService(repo);

    const result = await orderConfirmHandler({ service }, validRequest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ORDER_NOT_FOUND');
    }
  });

  it('returns VERSION_CONFLICT when expectedVersion mismatches', async () => {
    const repo = new InMemoryOrderRepo();
    repo.seed(makeOrder({ version: 3 }));
    const service = makeService(repo);

    const result = await orderConfirmHandler({ service }, validRequest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('VERSION_CONFLICT');
    }
  });
});
