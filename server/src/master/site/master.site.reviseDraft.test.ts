import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type DraftRecord,
  type HandlerDeps,
  type ReviseDraftRequest,
} from './master.site.reviseDraft.handler.js';

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-1',
    name: 'Old Name',
    domain: 'old.example.com',
    description: 'old description',
    status: 'draft',
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function fixedDeps(seed: DraftRecord[] = [seedDraft()]): HandlerDeps {
  const base = createInMemoryDeps(seed);
  let counter = 0;
  return {
    draftRepo: base.draftRepo,
    idempotencyRepo: base.idempotencyRepo,
    clock: { now: () => new Date('2024-06-01T12:00:00.000Z') },
    idGenerator: {
      next: () => {
        counter += 1;
        return `receipt-${counter}`;
      },
    },
  };
}

function validRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    name: 'New Name',
    expectedVersion: 1,
    ...overrides,
  };
}

describe('master.site.reviseDraft handler', () => {
  it('revises a draft on the happy path', async () => {
    const deps = fixedDeps();
    const handler = createReviseDraftHandler(deps);

    const resp = await handler(validRequest());

    expect(resp.ok).toBe(true);
    if (!resp.ok) {
      throw new Error('expected success');
    }
    expect(resp.data.resultKind).toBe('revised');
    expect(resp.data.draftId).toBe('draft-1');
    expect(resp.data.version).toBe(2);
    expect(resp.data.updatedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(resp.data.receiptId).toBe('receipt-1');

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.name).toBe('New Name');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const handler = createReviseDraftHandler(fixedDeps());

    const missingDraftId = await handler({ idempotencyKey: 'k', expectedVersion: 1 });
    expect(missingDraftId.ok).toBe(false);
    if (missingDraftId.ok) {
      throw new Error('expected failure');
    }
    expect(missingDraftId.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler(validRequest({ expectedVersion: -1 }));
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) {
      throw new Error('expected failure');
    }
    expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const badStatus = await handler({ ...validRequest(), status: 'unknown' });
    expect(badStatus.ok).toBe(false);
    if (badStatus.ok) {
      throw new Error('expected failure');
    }
    expect(badStatus.code).toBe('INVALID_ARGUMENT');
  });

  it('replays the same receipt for a duplicate submission', async () => {
    const deps = fixedDeps();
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
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('reports version conflict and missing draft', async () => {
    const handler = createReviseDraftHandler(fixedDeps());

    const conflict = await handler(validRequest({ expectedVersion: 99 }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) {
      throw new Error('expected failure');
    }
    expect(conflict.code).toBe('VERSION_CONFLICT');

    const missing = await handler(validRequest({ draftId: 'nope' }));
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      throw new Error('expected failure');
    }
    expect(missing.code).toBe('DRAFT_NOT_FOUND');
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const handler = createReviseDraftHandler(fixedDeps());

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler(validRequest({ name: 'Different Name' }));
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) {
      throw new Error('expected failure');
    }
    expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
