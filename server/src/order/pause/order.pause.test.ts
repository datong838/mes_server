import { describe, expect, it } from 'vitest';
import {
  createInMemoryOrderRepo,
  isOrderError,
  pauseOrder,
  type OrderRecord,
  type PauseDeps,
} from './order.pause.handler.js';

function seedOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: 'ord-1',
    tenantId: 't-1',
    status: 'paid',
    pausedAt: null,
    pauseReason: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed: OrderRecord[] = [seedOrder()]): PauseDeps {
  let tick = 0;
  return {
    repo: createInMemoryOrderRepo(seed),
    now: () => new Date(Date.UTC(2024, 0, 2, 0, 0, tick++)),
  };
}

describe('order.pause handler', () => {
  it('pauses a paid order (normal path)', async () => {
    const deps = makeDeps();
    const result = await pauseOrder(deps, {
      orderId: 'ord-1',
      tenantId: 't-1',
      reason: 'customer request',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.value.status).toBe('paused');
    expect(result.value.pauseReason).toBe('customer request');
    expect(result.value.idempotent).toBe(false);

    const stored = await deps.repo.findById('t-1', 'ord-1');
    expect(stored).not.toBeNull();
    expect(stored?.status).toBe('paused');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const result = await pauseOrder(deps, { orderId: '', tenantId: 't-1' });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(isOrderError(result.error)).toBe(true);
    expect(result.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await pauseOrder(deps, null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) {
      throw new Error('expected failure');
    }
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const payload = {
      orderId: 'ord-1',
      tenantId: 't-1',
      reason: 'dup',
      idempotencyKey: 'key-1',
    };
    const first = await pauseOrder(deps, payload);
    const second = await pauseOrder(deps, payload);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('expected success');
    }
    expect(second.value.idempotent).toBe(true);
    expect(second.value.pausedAt).toBe(first.value.pausedAt);
    expect(second.value.status).toBe('paused');
  });

  it('returns ORDER_NOT_FOUND for unknown order', async () => {
    const deps = makeDeps();
    const result = await pauseOrder(deps, { orderId: 'missing', tenantId: 't-1' });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('ORDER_NOT_FOUND');
  });

  it('returns ORDER_STATE_CONFLICT for non-pausable status', async () => {
    const deps = makeDeps([seedOrder({ status: 'completed' })]);
    const result = await pauseOrder(deps, { orderId: 'ord-1', tenantId: 't-1' });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('ORDER_STATE_CONFLICT');
  });
});
