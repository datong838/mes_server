import { describe, expect, it } from 'vitest';
import {
  cancelUnstarted,
  createInMemoryDeps,
  isMaintenanceError,
  type MaintenanceOrderRecord,
} from './maintenance.cancelUnstarted.handler.js';

function makeOrder(overrides: Partial<MaintenanceOrderRecord> = {}): MaintenanceOrderRecord {
  return {
    id: 'ord-1',
    tenantId: 'tenant-1',
    status: 'scheduled',
    startedAt: null,
    cancelledAt: null,
    cancelReason: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const fixedNow = () => new Date('2024-06-01T12:00:00.000Z');

describe('maintenance.cancelUnstarted', () => {
  it('cancels an unstarted order (normal path)', async () => {
    const deps = createInMemoryDeps([makeOrder()]);
    deps.now = fixedNow;
    const result = await cancelUnstarted(deps, {
      tenantId: 'tenant-1',
      orderId: 'ord-1',
      reason: 'duplicate request',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.value.status).toBe('cancelled');
    expect(result.value.cancelledAt).toBe('2024-06-01T12:00:00.000Z');
    expect(result.value.cancelReason).toBe('duplicate request');
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await deps.repo.findById('tenant-1', 'ord-1');
    expect(stored).not.toBeNull();
    expect(stored?.status).toBe('cancelled');
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps([makeOrder()]);

    const missingOrder = await cancelUnstarted(deps, { tenantId: 'tenant-1' });
    expect(missingOrder.ok).toBe(false);
    if (missingOrder.ok) {
      throw new Error('expected failure');
    }
    expect(missingOrder.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await cancelUnstarted(deps, 'nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) {
      throw new Error('expected failure');
    }
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const badReason = await cancelUnstarted(deps, {
      tenantId: 'tenant-1',
      orderId: 'ord-1',
      reason: 42,
    });
    expect(badReason.ok).toBe(false);
    if (badReason.ok) {
      throw new Error('expected failure');
    }
    expect(badReason.error.code).toBe('INVALID_ARGUMENT');
    expect(isMaintenanceError(badReason.error)).toBe(true);
  });

  it('is idempotent on repeated submission with same idempotency key', async () => {
    const deps = createInMemoryDeps([makeOrder()]);
    deps.now = fixedNow;
    const payload = {
      tenantId: 'tenant-1',
      orderId: 'ord-1',
      reason: 'no longer needed',
      idempotencyKey: 'idem-abc',
    };

    const first = await cancelUnstarted(deps, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected success');
    }
    expect(first.value.idempotentReplay).toBe(false);

    const second = await cancelUnstarted(deps, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected success');
    }
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.cancelledAt).toBe(first.value.cancelledAt);
    expect(second.value.orderId).toBe(first.value.orderId);
  });

  it('rejects cancelling an already started order', async () => {
    const deps = createInMemoryDeps([
      makeOrder({ status: 'in_progress', startedAt: '2024-05-01T00:00:00.000Z' }),
    ]);
    const result = await cancelUnstarted(deps, { tenantId: 'tenant-1', orderId: 'ord-1' });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('ORDER_ALREADY_STARTED');
  });

  it('returns ORDER_NOT_FOUND for unknown order', async () => {
    const deps = createInMemoryDeps([]);
    const result = await cancelUnstarted(deps, { tenantId: 'tenant-1', orderId: 'missing' });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('ORDER_NOT_FOUND');
  });
});
