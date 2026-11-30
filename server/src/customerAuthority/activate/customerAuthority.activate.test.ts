import { describe, expect, it } from 'vitest';
import {
  CustomerAuthorityActivateService,
  InMemoryCustomerAuthorityRepo,
  createActivateHandler,
  type CustomerAuthorityRecord,
} from './customerAuthority.activate.handler.js';

function seed(): CustomerAuthorityRecord[] {
  return [
    {
      authorityId: 'auth-1',
      customerId: 'cust-1',
      status: 'INACTIVE',
      activatedAt: null,
      version: 1,
    },
    {
      authorityId: 'auth-2',
      customerId: 'cust-2',
      status: 'ACTIVE',
      activatedAt: '2024-01-01T00:00:00.000Z',
      version: 3,
    },
  ];
}

describe('customerAuthority.activate', () => {
  it('activates an inactive authority (normal path)', async () => {
    const repo = new InMemoryCustomerAuthorityRepo(seed());
    const service = new CustomerAuthorityActivateService(repo);
    const result = await service.activate({
      customerId: 'cust-1',
      authorityId: 'auth-1',
      operatorId: 'op-1',
      requestId: 'req-normal-1',
      effectiveAt: '2024-05-01T10:00:00.000Z',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ACTIVE');
    expect(result.value.activatedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.value.idempotent).toBe(false);

    const stored = await repo.findById('auth-1');
    expect(stored?.status).toBe('ACTIVE');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = new InMemoryCustomerAuthorityRepo(seed());
    const service = new CustomerAuthorityActivateService(repo);

    const missing = await service.activate({ authorityId: 'auth-1', operatorId: 'op-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(missing.error.details?.field).toBe('customerId');
    }

    const badDate = await service.activate({
      customerId: 'cust-1',
      authorityId: 'auth-1',
      operatorId: 'op-1',
      effectiveAt: 'not-a-date',
    });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe('INVALID_ARGUMENT');
      expect(badDate.error.details?.field).toBe('effectiveAt');
    }

    const notObject = await service.activate(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const repo = new InMemoryCustomerAuthorityRepo(seed());
    const service = new CustomerAuthorityActivateService(repo);
    const payload = {
      customerId: 'cust-1',
      authorityId: 'auth-1',
      operatorId: 'op-1',
      requestId: 'req-dup-1',
      effectiveAt: '2024-05-01T10:00:00.000Z',
    };

    const first = await service.activate(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotent).toBe(false);

    const second = await service.activate(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotent).toBe(true);
    expect(second.value.activatedAt).toBe(first.value.activatedAt);

    const stored = await repo.findById('auth-1');
    expect(stored?.version).toBe(2);
  });

  it('returns NOT_FOUND for unknown authority and CONFLICT for customer mismatch', async () => {
    const repo = new InMemoryCustomerAuthorityRepo(seed());
    const service = new CustomerAuthorityActivateService(repo);

    const missing = await service.activate({
      customerId: 'cust-1',
      authorityId: 'auth-missing',
      operatorId: 'op-1',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
    }

    const mismatch = await service.activate({
      customerId: 'cust-other',
      authorityId: 'auth-1',
      operatorId: 'op-1',
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe('CONFLICT');
    }
  });

  it('handler maps results to HTTP status codes', async () => {
    const repo = new InMemoryCustomerAuthorityRepo(seed());
    const service = new CustomerAuthorityActivateService(repo);
    const handler = createActivateHandler(service);

    const ok = await handler({
      body: { customerId: 'cust-1', authorityId: 'auth-1', operatorId: 'op-1' },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('ACTIVE');

    const bad = await handler({ body: { authorityId: 'auth-1' } });
    expect(bad.status).toBe(400);

    const notFound = await handler({
      body: { customerId: 'cust-1', authorityId: 'nope', operatorId: 'op-1' },
    });
    expect(notFound.status).toBe(404);
  });
});
