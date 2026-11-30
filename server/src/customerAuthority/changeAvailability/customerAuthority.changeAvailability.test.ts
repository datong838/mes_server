import { describe, expect, it } from 'vitest';
import {
  changeAvailability,
  createInMemoryDeps,
  validateRequest,
  type CustomerAuthorityRecord,
  type HandlerDeps,
} from './customerAuthority.changeAvailability.handler.js';

function makeDeps(seed: CustomerAuthorityRecord[]): HandlerDeps {
  const deps = createInMemoryDeps();
  const store = new Map<string, CustomerAuthorityRecord>();
  for (const r of seed) {
    store.set(r.authorityId, r);
  }
  const idempotency = new Map<string, { requestId: string; fingerprint: string; response: unknown }>();
  deps.authorityRepo = {
    async findById(authorityId: string) {
      return store.get(authorityId);
    },
    async updateAvailability(authorityId, availability, updatedAt) {
      const current = store.get(authorityId);
      if (!current) {
        throw new Error('missing');
      }
      const next: CustomerAuthorityRecord = { ...current, availability, updatedAt };
      store.set(authorityId, next);
      return next;
    },
  };
  deps.idempotencyRepo = {
    async get(requestId: string) {
      return idempotency.get(requestId) as never;
    },
    async put(record) {
      idempotency.set(record.requestId, record as never);
    },
  };
  deps.clock = { now: () => new Date('2024-01-01T00:00:00.000Z') };
  return deps;
}

const seedRecord: CustomerAuthorityRecord = {
  authorityId: 'auth-1',
  customerId: 'cust-1',
  availability: 'AVAILABLE',
  updatedAt: '2023-12-31T00:00:00.000Z',
};

describe('customerAuthority.changeAvailability', () => {
  it('changes availability on the happy path', async () => {
    const deps = makeDeps([seedRecord]);
    const result = await changeAvailability(deps, {
      customerId: 'cust-1',
      authorityId: 'auth-1',
      availability: 'UNAVAILABLE',
      reason: 'customer requested',
      requestId: 'req-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.availability).toBe('UNAVAILABLE');
    expect(result.value.previousAvailability).toBe('AVAILABLE');
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.changedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([seedRecord]);
    const missing = await changeAvailability(deps, {
      customerId: 'cust-1',
      availability: 'UNAVAILABLE',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badEnum = await changeAvailability(deps, {
      customerId: 'cust-1',
      authorityId: 'auth-1',
      availability: 'MAYBE',
    });
    expect(badEnum.ok).toBe(false);
    if (!badEnum.ok) {
      expect(badEnum.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = validateRequest(null);
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent for repeated requestId', async () => {
    const deps = makeDeps([seedRecord]);
    const payload = {
      customerId: 'cust-1',
      authorityId: 'auth-1',
      availability: 'UNAVAILABLE' as const,
      requestId: 'req-dup',
    };
    const first = await changeAvailability(deps, payload);
    expect(first.ok).toBe(true);
    const second = await changeAvailability(deps, payload);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.idempotentReplay).toBe(true);
      expect(second.value.changedAt).toBe(first.value.changedAt);
    }
  });

  it('returns NOT_FOUND when authority does not exist', async () => {
    const deps = makeDeps([]);
    const result = await changeAvailability(deps, {
      customerId: 'cust-1',
      authorityId: 'missing',
      availability: 'AVAILABLE',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });
});
