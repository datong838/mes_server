import { describe, it, expect, beforeEach } from 'vitest';
import {
  createReviseDraftHandler,
  InMemoryTrustGovernanceStore,
  type DraftRecord,
} from './rule.trustGovernance.reviseDraft.handler.js';

function seedDraft(store: InMemoryTrustGovernanceStore): DraftRecord {
  const draft: DraftRecord = {
    draftId: 'draft-1',
    version: 1,
    title: 'Original Title',
    content: 'Original content',
    tags: ['a', 'b'],
    updatedAt: new Date('2024-01-01T00:00:00.000Z').toISOString(),
  };
  store.saveDraft(draft);
  return draft;
}

describe('rule.trustGovernance.reviseDraft', () => {
  let store: InMemoryTrustGovernanceStore;
  let handler: ReturnType<typeof createReviseDraftHandler>;

  beforeEach(() => {
    store = new InMemoryTrustGovernanceStore();
    handler = createReviseDraftHandler(store);
  });

  it('revises a draft on the happy path and bumps version', () => {
    seedDraft(store);
    const res = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      expectedVersion: 1,
      actorId: 'user-1',
      patch: { title: 'New Title', tags: ['x'] },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('revised');
    expect(res.value.version).toBe(2);
    expect(res.value.draftId).toBe('draft-1');
    expect(res.value.idempotencyKey).toBe('idem-1');
    expect(res.value.receiptId.length).toBeGreaterThan(0);

    const stored = store.getDraft('draft-1');
    expect(stored?.title).toBe('New Title');
    expect(stored?.tags).toEqual(['x']);
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', () => {
    seedDraft(store);

    const missingDraft = handler({
      idempotencyKey: 'idem-x',
      expectedVersion: 1,
      actorId: 'user-1',
      patch: { title: 'T' },
    });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) expect(missingDraft.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-y',
      expectedVersion: 0,
      actorId: 'user-1',
      patch: { title: 'T' },
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-z',
      expectedVersion: 1,
      actorId: 'user-1',
      patch: {},
    });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', () => {
    seedDraft(store);
    const payload = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      expectedVersion: 1,
      actorId: 'user-1',
      patch: { content: 'Updated content' },
    };

    const first = handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.version).toBe(first.value.version);
    expect(store.getDraft('draft-1')?.version).toBe(2);

    const conflicting = handler({ ...payload, patch: { content: 'Different' } });
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports VERSION_CONFLICT when expectedVersion is stale', () => {
    seedDraft(store);
    const res = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-stale',
      expectedVersion: 5,
      actorId: 'user-1',
      patch: { title: 'T' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('VERSION_CONFLICT');
  });
});
