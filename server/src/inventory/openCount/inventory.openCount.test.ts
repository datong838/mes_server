import { describe, expect, it } from 'vitest';
import {
  InMemoryOpenCountRepo,
  createInventoryOpenCountHandler,
  validateOpenCountRequest,
} from './inventory.openCount.handler.js';

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    warehouseId: 'wh-1',
    countDate: '2024-05-01',
    idempotencyKey: 'idem-1',
    operatorId: 'user-1',
    ...overrides,
  };
}

describe('inventory.openCount handler', () => {
  it('opens a count on the happy path', async () => {
    const handler = createInventoryOpenCountHandler(new InMemoryOpenCountRepo());
    const result = await handler(baseRequest({ remark: 'monthly count' }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('OPEN');
    expect(result.data.tenantId).toBe('tenant-1');
    expect(result.data.warehouseId).toBe('wh-1');
    expect(result.data.countDate).toBe('2024-05-01');
    expect(result.data.remark).toBe('monthly count');
    expect(result.data.idempotentReplay).toBe(false);
    expect(result.data.countId.length).toBeGreaterThan(0);
  });

  it('rejects invalid parameters', async () => {
    const handler = createInventoryOpenCountHandler(new InMemoryOpenCountRepo());

    const missing = await handler(baseRequest({ warehouseId: '' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('MISSING_FIELD');

    const badDate = await handler(baseRequest({ countDate: '2024-13-40' }));
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.code).toBe('INVALID_DATE');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const handler = createInventoryOpenCountHandler(new InMemoryOpenCountRepo());
    const first = await handler(baseRequest());
    const second = await handler(baseRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.countId).toBe(first.data.countId);
    expect(second.data.idempotentReplay).toBe(true);
  });

  it('conflicts when a different idempotency key targets an already open count', async () => {
    const handler = createInventoryOpenCountHandler(new InMemoryOpenCountRepo());
    const first = await handler(baseRequest());
    expect(first.ok).toBe(true);

    const conflict = await handler(baseRequest({ idempotencyKey: 'idem-2' }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('CONFLICT_ALREADY_OPEN');
  });

  it('validates request shape directly', () => {
    const ok = validateOpenCountRequest(baseRequest());
    expect(ok.ok).toBe(true);

    const bad = validateOpenCountRequest({ ...baseRequest(), remark: 42 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('INVALID_ARGUMENT');
  });
});
