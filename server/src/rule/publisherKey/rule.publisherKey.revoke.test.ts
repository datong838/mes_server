import { describe, expect, it } from 'vitest';
import {
  revokePublisherKey,
  type HandlerDeps,
  type PublisherKeyRecord,
  type PublisherKeyRepo,
} from './rule.publisherKey.revoke.handler.js';

interface InMemoryRepo extends PublisherKeyRepo {
  store: Map<string, PublisherKeyRecord>;
  markRevokedCalls: number;
}

function createRepo(seed: PublisherKeyRecord[]): InMemoryRepo {
  const store = new Map<string, PublisherKeyRecord>();
  for (const record of seed) {
    store.set(record.publisherKeyId, { ...record });
  }
  const repo: InMemoryRepo = {
    store,
    markRevokedCalls: 0,
    async findById(publisherKeyId: string) {
      const found = store.get(publisherKeyId);
      return found ? { ...found } : null;
    },
    async markRevoked(input) {
      repo.markRevokedCalls += 1;
      const current = store.get(input.publisherKeyId);
      if (!current) {
        throw new Error(`record ${input.publisherKeyId} disappeared`);
      }
      const updated: PublisherKeyRecord = {
        ...current,
        status: 'REVOKED',
        revokedAt: input.revokedAt,
        revokeReason: input.reason,
        revokedBy: input.operatorId,
      };
      store.set(input.publisherKeyId, updated);
      return { ...updated };
    },
  };
  return repo;
}

function fixedDeps(repo: PublisherKeyRepo): HandlerDeps {
  let counter = 0;
  return {
    repo,
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGen: { next: () => `trace-${++counter}` },
  };
}

const activeKey: PublisherKeyRecord = {
  publisherKeyId: 'pk-001',
  tenantId: 'tenant-a',
  status: 'ACTIVE',
  revokedAt: null,
  revokeReason: null,
  revokedBy: null,
};

describe('rule.publisherKey.revoke handler', () => {
  it('revokes an active publisher key (happy path)', async () => {
    const repo = createRepo([activeKey]);
    const result = await revokePublisherKey(
      { publisherKeyId: 'pk-001', reason: 'leaked', operatorId: 'user-1' },
      fixedDeps(repo),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('REVOKED');
    expect(result.value.publisherKeyId).toBe('pk-001');
    expect(result.value.revokedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.value.reason).toBe('leaked');
    expect(result.value.operatorId).toBe('user-1');
    expect(result.value.idempotent).toBe(false);
    expect(repo.markRevokedCalls).toBe(1);
    expect(repo.store.get('pk-001')?.status).toBe('REVOKED');
  });

  it('rejects invalid arguments', async () => {
    const repo = createRepo([activeKey]);
    const deps = fixedDeps(repo);

    const missing = await revokePublisherKey({}, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const blank = await revokePublisherKey({ publisherKeyId: '   ' }, deps);
    expect(blank.ok).toBe(false);
    if (!blank.ok) {
      expect(blank.error.code).toBe('INVALID_ARGUMENT');
    }

    const badReason = await revokePublisherKey(
      { publisherKeyId: 'pk-001', reason: 42 },
      deps,
    );
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) {
      expect(badReason.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await revokePublisherKey('pk-001', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    expect(repo.markRevokedCalls).toBe(0);
  });

  it('is idempotent on repeated revoke', async () => {
    const repo = createRepo([activeKey]);
    const deps = fixedDeps(repo);

    const first = await revokePublisherKey(
      { publisherKeyId: 'pk-001', reason: 'leaked', operatorId: 'user-1' },
      deps,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotent).toBe(false);

    const second = await revokePublisherKey(
      { publisherKeyId: 'pk-001', reason: 'again', operatorId: 'user-2' },
      deps,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotent).toBe(true);
    expect(second.value.revokedAt).toBe(first.value.revokedAt);
    expect(second.value.reason).toBe('leaked');
    expect(second.value.operatorId).toBe('user-1');
    expect(repo.markRevokedCalls).toBe(1);
  });

  it('returns NOT_FOUND for unknown key', async () => {
    const repo = createRepo([]);
    const result = await revokePublisherKey({ publisherKeyId: 'pk-missing' }, fixedDeps(repo));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
    expect(repo.markRevokedCalls).toBe(0);
  });
});
