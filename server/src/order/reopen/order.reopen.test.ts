import { describe, expect, it } from 'vitest';

import {
  handleOrderReopen,
  reopenOrder,
  validateReopenRequest,
  type Clock,
  type IdempotencyRepo,
  type OrderRecord,
  type OrderRepo,
  type ReopenDeps,
  type ReopenOrderResponse,
} from './order.reopen.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

class InMemoryOrderRepo implements OrderRepo {
  private readonly store = new Map<string, OrderRecord>();

  constructor(seed: readonly OrderRecord[]) {
    for (const record of seed) {
      this.store.set(`${record.tenantId}:${record.id}`, record);
    }
  }

  async findById(tenantId: string, orderId: string): Promise<OrderRecord | null> {
    return this.store.get(`${tenantId}:${orderId}`) ?? null;
  }

  async save(record: OrderRecord): Promise<void> {
    this.store.set(`${record.tenantId}:${record.id}`, record);
  }
}

class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, ReopenOrderResponse>();

  async get(tenantId: string, key: string): Promise<ReopenOrderResponse | null> {
    return this.store.get(`${tenantId}:${key}`) ?? null;
  }

  async put(tenantId: string, key: string, response: ReopenOrderResponse): Promise<void> {
    this.store.set(`${tenantId}:${key}`, response);
  }
}

const fixedClock: Clock = { now: () => FIXED_NOW };

function seedOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: 'ord_1001',
    tenantId: 'tenant_a',
    status: 'CONFIRMED',
    version: 3,
    reopenedAt: null,
    updatedAt: '2024-04-30T09:00:00.000Z',
    ...overrides,
  };
}

function buildDeps(order: OrderRecord | null): ReopenDeps {
  return {
    orders: new InMemoryOrderRepo(order === null ? [] : [order]),
    idempotency: new InMemoryIdempotencyRepo(),
    clock: fixedClock,
  };
}

const validRequest = {
  orderId: 'ord_1001',
  tenantId: 'tenant_a',
  reason: 'customer requested correction',
  expectedVersion: 3,
  idempotencyKey: 'idem-key-0001',
};

describe('order.reopen validateReopenRequest', () => {
  it('accepts a well-formed request', () => {
    const result = validateReopenRequest(validRequest);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.orderId).toBe('ord_1001');
      expect(result.value.reason).toBe('customer requested correction');
    }
  });

  it('rejects malformed input with INVALID_ARGUMENT', () => {
    const result = validateReopenRequest({ ...validRequest, expectedVersion: -1 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects a non-object payload', () => {
    const result = validateReopenRequest('not-an-object');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('INVALID_ARGUMENT');
    }
  });
});

describe('order.reopen reopenOrder', () => {
  it('reopens a CONFIRMED order and bumps version', async () => {
    const deps = buildDeps(seedOrder());
    const result = await reopenOrder(deps, validRequest);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('SUBMITTED');
      expect(result.value.version).toBe(4);
      expect(result.value.reopenedAt).toBe(FIXED_NOW.toISOString());
      expect(result.value.idempotentReplay).toBe(false);
    }
    const stored = await deps.orders.findById('tenant_a', 'ord_1001');
    expect(stored?.status).toBe('SUBMITTED');
    expect(stored?.version).toBe(4);
  });

  it('rejects an order in a non-reopenable state', async () => {
    const deps = buildDeps(seedOrder({ status: 'DRAFT' }));
    const result = await reopenOrder(deps, validRequest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('INVALID_STATE_TRANSITION');
    }
  });

  it('is idempotent on repeated submission with the same key', async () => {
    const deps = buildDeps(seedOrder());
    const first = await reopenOrder(deps, validRequest);
    const second = await reopenOrder(deps, validRequest);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.idempotentReplay).toBe(true);
      expect(second.value.version).toBe(first.value.version);
      expect(second.value.reopenedAt).toBe(first.value.reopenedAt);
    }
    const stored = await deps.orders.findById('tenant_a', 'ord_1001');
    expect(stored?.version).toBe(4);
  });
});

describe('order.reopen handleOrderReopen', () => {
  it('returns 200 with data on the happy path', async () => {
    const deps = buildDeps(seedOrder());
    const result = await handleOrderReopen({ deps, traceId: 'trace-1' }, validRequest);
    expect(result.status).toBe(200);
    expect(result.body['ok']).toBe(true);
    expect(result.body['traceId']).toBe('trace-1');
  });

  it('returns 400 for invalid parameters', async () => {
    const deps = buildDeps(seedOrder());
    const result = await handleOrderReopen({ deps }, { ...validRequest, idempotencyKey: 'short' });
    expect(result.status).toBe(400);
    expect(result.body['code']).toBe('INVALID_ARGUMENT');
  });

  it('returns 409 on version conflict and 200 replay on duplicate submission', async () => {
    const deps = buildDeps(seedOrder());
    const conflict = await handleOrderReopen(
      { deps },
      { ...validRequest, expectedVersion: 99 },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body['code']).toBe('VERSION_CONFLICT');

    const first = await handleOrderReopen({ deps }, validRequest);
    expect(first.status).toBe(200);
    const replay = await handleOrderReopen({ deps }, validRequest);
    expect(replay.status).toBe(200);
    const data = replay.body['data'] as ReopenOrderResponse;
    expect(data.idempotentReplay).toBe(true);
  });
});
