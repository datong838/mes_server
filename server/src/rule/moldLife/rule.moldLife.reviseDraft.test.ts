import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type DraftRecord,
  type HandlerDeps,
  type ReviseDraftRequest,
  type ReviseDraftResponse,
} from './rule.moldLife.reviseDraft.handler.js';

function makeDeps(seed?: DraftRecord[]): HandlerDeps {
  const deps = createInMemoryDeps();
  let counter = 0;
  const fixedNow = new Date('2024-01-01T00:00:00.000Z');
  const base: HandlerDeps = {
    draftRepo: deps.draftRepo,
    receiptRepo: deps.receiptRepo,
    clock: { now: () => fixedNow },
    idGenerator: { next: () => `receipt-${++counter}` },
  };
  if (seed !== undefined) {
    for (const record of seed) {
      void base.draftRepo.save(record);
    }
  }
  return base;
}

function seedDraft(overrides?: Partial<DraftRecord>): DraftRecord {
  return {
    draftId: 'draft-1',
    version: 1,
    payload: { name: 'mold-a', life: 1000 },
    status: 'draft',
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    baseVersion: 1,
    patch: { life: 1200 },
    idempotencyKey: 'idem-1',
    operatorId: 'user-1',
    reason: 'adjust life',
    ...overrides,
  };
}

describe('rule.moldLife.reviseDraft', () => {
  it('revises an existing draft and returns a receipt', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    const data: ReviseDraftResponse = result.data;
    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.version).toBe(2);
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.receiptId).toBe('receipt-1');
    expect(data.revisedAt).toBe('2024-01-01T00:00:00.000Z');

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.version).toBe(2);
    expect(stored?.status).toBe('revised');
    expect(stored?.payload).toEqual({ name: 'mold-a', life: 1200 });
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const badBody = await handler({ draftId: '', baseVersion: 0, patch: null });
    expect(badBody.ok).toBe(false);
    if (badBody.ok) {
      throw new Error('expected failure');
    }
    expect(badBody.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) {
      throw new Error('expected failure');
    }
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler(validRequest({ baseVersion: 1.5 }));
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) {
      throw new Error('expected failure');
    }
    expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected success');
    }

    const second = await handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected success');
    }

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('reports NOT_FOUND and VERSION_CONFLICT appropriately', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const missing = await handler(validRequest({ draftId: 'draft-x' }));
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      throw new Error('expected failure');
    }
    expect(missing.error.code).toBe('NOT_FOUND');

    const conflict = await handler(validRequest({ baseVersion: 5 }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) {
      throw new Error('expected failure');
    }
    expect(conflict.error.code).toBe('VERSION_CONFLICT');
  });
});
