import { describe, expect, it } from 'vitest';
import {
  InMemoryResourcePoolRepo,
  createResourcePoolRegisterHandler,
  type RegisterResourcePoolResult,
} from './resourcePool.register.handler.js';

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-001',
    poolName: 'pool-alpha',
    kind: 'compute',
    region: 'cn-north-1',
    capacity: 16,
    idempotencyKey: 'idem-001',
    ...overrides,
  };
}

describe('resourcePool.register handler', () => {
  it('registers a new resource pool on the happy path', async () => {
    const handler = createResourcePoolRegisterHandler(new InMemoryResourcePoolRepo());
    const res = await handler(validPayload());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const data = res.data as RegisterResourcePoolResult;
    expect(data.created).toBe(true);
    expect(data.pool.poolId).toMatch(/[0-9a-f-]{36}/);
    expect(data.pool.tenantId).toBe('tenant-001');
    expect(data.pool.poolName).toBe('pool-alpha');
    expect(data.pool.kind).toBe('compute');
    expect(data.pool.capacity).toBe(16);
    expect(data.pool.status).toBe('active');
  });

  it('rejects invalid payloads with proper error codes', async () => {
    const handler = createResourcePoolRegisterHandler(new InMemoryResourcePoolRepo());

    const missing = await handler({ tenantId: 'tenant-001' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
      expect(missing.error.details?.['missing']).toEqual(
        expect.arrayContaining(['poolName', 'kind', 'region', 'idempotencyKey']),
      );
    }

    const badKind = await handler(validPayload({ kind: 'gpu' }));
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) {
      expect(badKind.error.code).toBe('INVALID_ARGUMENT');
    }

    const badCapacity = await handler(validPayload({ capacity: -5 }));
    expect(badCapacity.ok).toBe(false);
    if (!badCapacity.ok) {
      expect(badCapacity.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const handler = createResourcePoolRegisterHandler(new InMemoryResourcePoolRepo());
    const first = await handler(validPayload());
    const second = await handler(validPayload());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const a = first.data as RegisterResourcePoolResult;
    const b = second.data as RegisterResourcePoolResult;
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.pool.poolId).toBe(a.pool.poolId);
  });

  it('rejects a different pool name reusing an existing name for the same tenant', async () => {
    const handler = createResourcePoolRegisterHandler(new InMemoryResourcePoolRepo());
    const first = await handler(validPayload());
    expect(first.ok).toBe(true);
    const dup = await handler(validPayload({ idempotencyKey: 'idem-002' }));
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.error.code).toBe('DUPLICATE_POOL');
    }
  });
});
