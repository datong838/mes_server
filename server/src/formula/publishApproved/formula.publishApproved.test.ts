import { describe, expect, it } from 'vitest';
import {
  createPublishApprovedHandler,
  type FormulaRecord,
  type FormulaRepo,
  type IdempotencyRepo,
  type PublishApprovedResponse,
} from './formula.publishApproved.handler.js';

interface StoredIdem {
  requestHash: string;
  response: PublishApprovedResponse;
}

function makeDeps(seed: FormulaRecord[]) {
  const records = new Map<string, FormulaRecord>();
  for (const r of seed) {
    records.set(`${r.tenantId}|${r.formulaId}|${r.version}`, { ...r });
  }
  const idem = new Map<string, StoredIdem>();
  let tick = 0;

  const formulaRepo: FormulaRepo = {
    async findById(tenantId, formulaId, version) {
      const found = records.get(`${tenantId}|${formulaId}|${version}`);
      return found ? { ...found } : null;
    },
    async markPublished(tenantId, formulaId, version, publishedAt) {
      const key = `${tenantId}|${formulaId}|${version}`;
      const found = records.get(key);
      if (!found) {
        throw new Error('record vanished');
      }
      const updated: FormulaRecord = {
        ...found,
        status: 'published',
        publishedAt,
        updatedAt: publishedAt,
      };
      records.set(key, updated);
      return { ...updated };
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, key) {
      const found = idem.get(`${tenantId}|${key}`);
      return found ? { requestHash: found.requestHash, response: { ...found.response } } : null;
    },
    async put(tenantId, key, requestHash, response) {
      idem.set(`${tenantId}|${key}`, { requestHash, response: { ...response } });
    },
  };

  const clock = {
    now(): Date {
      tick += 1;
      return new Date(Date.UTC(2024, 0, 1, 0, 0, tick));
    },
  };

  return { formulaRepo, idempotencyRepo, clock, records, idem };
}

function approvedRecord(): FormulaRecord {
  return {
    formulaId: 'F-1001',
    tenantId: 'tenant-a',
    version: 3,
    status: 'approved',
    approvedBy: 'user-1',
    approvedAt: '2023-12-31T00:00:00.000Z',
    publishedAt: null,
    updatedAt: '2023-12-31T00:00:00.000Z',
  };
}

const validRequest = {
  tenantId: 'tenant-a',
  formulaId: 'F-1001',
  version: 3,
  operatorId: 'user-1',
  idempotencyKey: 'idem-key-0001',
  comment: 'ready for production',
};

describe('formula.publishApproved handler', () => {
  it('publishes an approved formula version (happy path)', async () => {
    const deps = makeDeps([approvedRecord()]);
    const handler = createPublishApprovedHandler(deps);

    const result = await handler(validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('published');
    expect(result.data.formulaId).toBe('F-1001');
    expect(result.data.version).toBe(3);
    expect(result.data.idempotentReplay).toBe(false);
    expect(result.data.publishedAt).toBe('2024-01-01T00:00:01.000Z');

    const stored = deps.records.get('tenant-a|F-1001|3');
    expect(stored?.status).toBe('published');
    expect(stored?.publishedAt).toBe('2024-01-01T00:00:01.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps([approvedRecord()]);
    const handler = createPublishApprovedHandler(deps);

    const badVersion = await handler({ ...validRequest, version: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
      expect(badVersion.error.details?.field).toBe('version');
    }

    const missingKey = await handler({ ...validRequest, idempotencyKey: 'short' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
      expect(missingKey.error.details?.field).toBe('idempotencyKey');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    expect(deps.records.get('tenant-a|F-1001|3')?.status).toBe('approved');
  });

  it('is idempotent on repeated submission with the same key', async () => {
    const deps = makeDeps([approvedRecord()]);
    const handler = createPublishApprovedHandler(deps);

    const first = await handler(validRequest);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.publishedAt).toBe(first.data.publishedAt);
    expect(second.data.status).toBe('published');
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = makeDeps([approvedRecord()]);
    const handler = createPublishApprovedHandler(deps);

    const first = await handler(validRequest);
    expect(first.ok).toBe(true);

    const conflict = await handler({ ...validRequest, comment: 'different comment' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('rejects publishing a non-approved version and unknown formula', async () => {
    const draft: FormulaRecord = { ...approvedRecord(), status: 'draft' };
    const deps = makeDeps([draft]);
    const handler = createPublishApprovedHandler(deps);

    const invalidState = await handler(validRequest);
    expect(invalidState.ok).toBe(false);
    if (!invalidState.ok) {
      expect(invalidState.error.code).toBe('INVALID_STATE');
      expect(invalidState.error.details?.currentStatus).toBe('draft');
    }

    const notFound = await handler({ ...validRequest, formulaId: 'F-9999', idempotencyKey: 'idem-key-0002' });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }
  });
});
