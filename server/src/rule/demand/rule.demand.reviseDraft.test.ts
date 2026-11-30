import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  createInMemoryReceiptRepo,
  createReviseDraftHandler,
  type DraftRecord,
  type HandlerDeps,
} from './rule.demand.reviseDraft.handler.js';

function makeDeps(seed: DraftRecord[] = []): HandlerDeps {
  let counter = 0;
  return {
    drafts: createInMemoryDraftRepo(seed),
    receipts: createInMemoryReceiptRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  };
}

const baseDraft: DraftRecord = {
  draftId: 'draft-1',
  version: 1,
  title: 'Original title',
  description: 'Original description',
  priority: 3,
  tags: ['a', 'b'],
  updatedAt: '2023-12-31T00:00:00.000Z',
};

const validRequest = {
  draftId: 'draft-1',
  idempotencyKey: 'idem-1',
  expectedVersion: 1,
  patch: { title: 'New title', priority: 5 },
};

describe('rule.demand.reviseDraft handler', () => {
  it('revises a draft on the happy path', () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);
    const result = handler(validRequest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('updated');
    expect(result.value.draftId).toBe('draft-1');
    expect(result.value.version).toBe(2);
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.updatedAt).toBe('2024-01-01T00:00:00.000Z');

    const stored = deps.drafts.get('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.title).toBe('New title');
    expect(stored?.priority).toBe(5);
    expect(stored?.description).toBe('Original description');
    expect(stored?.tags).toEqual(['a', 'b']);
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments', () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);

    const missingDraftId = handler({ ...validRequest, draftId: '' });
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) expect(missingDraftId.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = handler({ ...validRequest, expectedVersion: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = handler({ ...validRequest, patch: {} });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');

    const badPriority = handler({ ...validRequest, patch: { priority: 42 } });
    expect(badPriority.ok).toBe(false);
    if (!badPriority.ok) expect(badPriority.error.code).toBe('INVALID_ARGUMENT');

    const unknownField = handler({ ...validRequest, patch: { unknown: true } });
    expect(unknownField.ok).toBe(false);
    if (!unknownField.ok) expect(unknownField.error.code).toBe('INVALID_ARGUMENT');

    const notObject = handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);

    const first = handler(validRequest);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = handler(validRequest);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.resultKind).toBe('replayed');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.version).toBe(first.value.version);

    const stored = deps.drafts.get('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('reports version conflict and missing draft', () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);

    const conflict = handler({ ...validRequest, expectedVersion: 7 });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const missing = handler({ ...validRequest, draftId: 'nope' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('rejects idempotency key reuse across drafts', () => {
    const second: DraftRecord = { ...baseDraft, draftId: 'draft-2' };
    const deps = makeDeps([baseDraft, second]);
    const handler = createReviseDraftHandler(deps);

    const first = handler(validRequest);
    expect(first.ok).toBe(true);

    const reused = handler({ ...validRequest, draftId: 'draft-2' });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
