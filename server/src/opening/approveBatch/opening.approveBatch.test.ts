import { describe, expect, it } from 'vitest';
import {
  approveBatch,
  type ApproveBatchDeps,
  type ApproveBatchResponse,
  type IdempotencyStore,
  type OpeningRecord,
  type OpeningRepo,
} from './opening.approveBatch.handler.js';

function makeRepo(seed: OpeningRecord[]): OpeningRepo {
  const store = new Map<string, OpeningRecord>();
  for (const r of seed) {
    store.set(`${r.tenantId}:${r.id}`, { ...r });
  }
  return {
    async findByIds(tenantId, ids) {
      const out: OpeningRecord[] = [];
      for (const id of ids) {
        const found = store.get(`${tenantId}:${id}`);
        if (found) out.push({ ...found });
      }
      return out;
    },
    async updateStatus(tenantId, id, expectedVersion, nextStatus) {
      const key = `${tenantId}:${id}`;
      const current = store.get(key);
      if (!current || current.version !== expectedVersion) return null;
      const next: OpeningRecord = {
        ...current,
        status: nextStatus,
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
      };
      store.set(key, next);
      return { ...next };
    },
  };
}

function makeIdempotency(): IdempotencyStore {
  const map = new Map<string, ApproveBatchResponse>();
  return {
    async get(key) {
      const v = map.get(key);
      return v ? { ...v } : null;
    },
    async put(key, value) {
      map.set(key, { ...value });
    },
  };
}

function makeDeps(seed: OpeningRecord[]): ApproveBatchDeps {
  let counter = 0;
  return {
    repo: makeRepo(seed),
    idempotency: makeIdempotency(),
    newBatchId: () => `batch-${++counter}`,
  };
}

const seed: OpeningRecord[] = [
  { id: 'op-1', tenantId: 't-1', status: 'PENDING', version: 1, updatedAt: '2024-01-01T00:00:00Z' },
  { id: 'op-2', tenantId: 't-1', status: 'PENDING', version: 3, updatedAt: '2024-01-01T00:00:00Z' },
  { id: 'op-3', tenantId: 't-1', status: 'APPROVED', version: 2, updatedAt: '2024-01-01T00:00:00Z' },
];

const validReq = {
  tenantId: 't-1',
  approverId: 'u-9',
  idempotencyKey: 'idem-key-0001',
  openingIds: ['op-1', 'op-2', 'op-3', 'op-missing'],
  comment: 'bulk approve',
};

describe('opening.approveBatch', () => {
  it('approves pending openings and reports skipped/not-found', async () => {
    const deps = makeDeps(seed);
    const res = await approveBatch(validReq, deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.approvedCount).toBe(2);
    expect(res.value.skippedCount).toBe(1);
    expect(res.value.notFoundCount).toBe(1);
    expect(res.value.idempotentReplay).toBe(false);
    const byId = new Map(res.value.items.map((i) => [i.openingId, i]));
    expect(byId.get('op-1')?.outcome).toBe('APPROVED');
    expect(byId.get('op-1')?.version).toBe(2);
    expect(byId.get('op-3')?.outcome).toBe('SKIPPED_NOT_PENDING');
    expect(byId.get('op-missing')?.outcome).toBe('NOT_FOUND');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps(seed);
    const bad1 = await approveBatch(null, deps);
    expect(bad1.ok).toBe(false);
    if (!bad1.ok) expect(bad1.error.code).toBe('INVALID_ARGUMENT');

    const bad2 = await approveBatch({ ...validReq, openingIds: [] }, deps);
    expect(bad2.ok).toBe(false);
    if (!bad2.ok) expect(bad2.error.code).toBe('INVALID_ARGUMENT');

    const bad3 = await approveBatch({ ...validReq, idempotencyKey: 'short' }, deps);
    expect(bad3.ok).toBe(false);
    if (!bad3.ok) expect(bad3.error.code).toBe('INVALID_ARGUMENT');

    const bad4 = await approveBatch({ ...validReq, openingIds: ['bad id!'] }, deps);
    expect(bad4.ok).toBe(false);
    if (!bad4.ok) expect(bad4.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with same key', async () => {
    const deps = makeDeps(seed);
    const first = await approveBatch(validReq, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await approveBatch(validReq, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.batchId).toBe(first.value.batchId);
    expect(second.value.approvedCount).toBe(first.value.approvedCount);
  });
});
