import { describe, expect, it } from 'vitest';
import {
  createInMemoryStore,
  createReviseDraftHandler,
  type DraftRecord,
} from './rule.engineeringSpec.reviseDraft.handler.js';

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 3,
    content: { title: 'Spec A', owner: 'alice', status: 'draft' },
  };
}

function makeHandler(seed: DraftRecord[] = [seedDraft()]) {
  const store = createInMemoryStore(seed);
  let counter = 0;
  const handler = createReviseDraftHandler({
    draftRepo: store.draftRepo,
    receiptRepo: store.receiptRepo,
    newId: () => `receipt-${++counter}`,
  });
  return { handler, store };
}

describe('rule.engineeringSpec.reviseDraft', () => {
  it('revises a draft and bumps revision', async () => {
    const { handler, store } = makeHandler();
    const res = await handler({
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { title: 'Spec B' },
      idempotencyKey: 'idem-1',
      operator: 'bob',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('revised');
    expect(res.data.revision).toBe(4);
    expect(res.data.receiptId).toBe('receipt-1');
    expect(res.data.idempotencyKey).toBe('idem-1');
    const stored = await store.draftRepo.findById('draft-1');
    expect(stored?.revision).toBe(4);
    expect(stored?.content['title']).toBe('Spec B');
    expect(stored?.content['owner']).toBe('alice');
  });

  it('rejects invalid arguments', async () => {
    const { handler } = makeHandler();
    const missingKey = await handler({ draftId: 'draft-1', baseRevision: 3, patch: { title: 'x' } });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler({
      draftId: 'draft-1',
      baseRevision: 0,
      patch: { title: 'x' },
      idempotencyKey: 'idem-x',
    });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler({
      draftId: 'draft-1',
      baseRevision: 3,
      patch: {},
      idempotencyKey: 'idem-y',
    });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions', async () => {
    const { handler, store } = makeHandler();
    const req = {
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { title: 'Spec C' },
      idempotencyKey: 'idem-dup',
    };
    const first = await handler(req);
    const second = await handler(req);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    const stored = await store.draftRepo.findById('draft-1');
    expect(stored?.revision).toBe(4);
  });

  it('detects revision conflict and idempotency key reuse with different payload', async () => {
    const { handler } = makeHandler();
    const conflict = await handler({
      draftId: 'draft-1',
      baseRevision: 2,
      patch: { title: 'Spec D' },
      idempotencyKey: 'idem-c',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('REVISION_CONFLICT');

    const first = await handler({
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { title: 'Spec E' },
      idempotencyKey: 'idem-shared',
    });
    expect(first.ok).toBe(true);

    const reused = await handler({
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { title: 'Spec F' },
      idempotencyKey: 'idem-shared',
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const { handler } = makeHandler();
    const res = await handler({
      draftId: 'missing',
      baseRevision: 1,
      patch: { title: 'x' },
      idempotencyKey: 'idem-nf',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('DRAFT_NOT_FOUND');
  });
});
