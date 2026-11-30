import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  createInMemoryReceiptRepo,
  handler,
  type DraftRecord,
  type HandlerDeps,
} from './document.publication.reviseDraft.handler.js';

function buildDeps(seed?: DraftRecord): HandlerDeps {
  const drafts = createInMemoryDraftRepo();
  const receipts = createInMemoryReceiptRepo();
  let counter = 0;
  const deps: HandlerDeps = {
    drafts,
    receipts,
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    ids: { next: () => `receipt-${++counter}` },
  };
  if (seed !== undefined) {
    void drafts.save(seed);
  }
  return deps;
}

const seedDraft: DraftRecord = {
  draftId: 'draft-1',
  revision: 3,
  title: 'Original title',
  content: 'Original content',
  updatedAt: '2024-04-30T09:00:00.000Z',
};

const validRequest = {
  draftId: 'draft-1',
  baseRevision: 3,
  title: 'Revised title',
  content: 'Revised content',
  idempotencyKey: 'idem-1',
  actorId: 'user-1',
};

describe('document.publication.reviseDraft handler', () => {
  it('revises an existing draft on the happy path', async () => {
    const deps = buildDeps(seedDraft);
    const result = await handler(validRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.draftId).toBe('draft-1');
    expect(result.value.revision).toBe(4);
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.updatedAt).toBe('2024-05-01T10:00:00.000Z');

    const stored = await deps.drafts.findById('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.revision).toBe(4);
    expect(stored?.title).toBe('Revised title');
    expect(stored?.content).toBe('Revised content');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = buildDeps(seedDraft);

    const missingDraftId = await handler({ ...validRequest, draftId: '' }, deps);
    expect(missingDraftId.ok).toBe(false);
    if (missingDraftId.ok) return;
    expect(missingDraftId.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler({ ...validRequest, baseRevision: -1 }, deps);
    expect(badRevision.ok).toBe(false);
    if (badRevision.ok) return;
    expect(badRevision.code).toBe('INVALID_ARGUMENT');

    const noPatch = await handler(
      { draftId: 'draft-1', baseRevision: 3, idempotencyKey: 'idem-x', actorId: 'user-1' },
      deps,
    );
    expect(noPatch.ok).toBe(false);
    if (noPatch.ok) return;
    expect(noPatch.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope', deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('replays the same response for a repeated idempotency key', async () => {
    const deps = buildDeps(seedDraft);
    const first = await handler(validRequest, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('replayed');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.revision).toBe(first.value.revision);

    const stored = await deps.drafts.findById('draft-1');
    expect(stored?.revision).toBe(4);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const deps = buildDeps(seedDraft);
    const first = await handler(validRequest, deps);
    expect(first.ok).toBe(true);

    const conflicting = await handler({ ...validRequest, title: 'Another title' }, deps);
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) return;
    expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports DRAFT_NOT_FOUND and REVISION_CONFLICT', async () => {
    const emptyDeps = buildDeps();
    const notFound = await handler(validRequest, emptyDeps);
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.code).toBe('DRAFT_NOT_FOUND');

    const deps = buildDeps(seedDraft);
    const stale = await handler({ ...validRequest, baseRevision: 1 }, deps);
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.code).toBe('REVISION_CONFLICT');
  });
});
