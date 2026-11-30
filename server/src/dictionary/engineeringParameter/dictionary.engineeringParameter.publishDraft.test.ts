import { describe, expect, it } from 'vitest';

import {
  createInMemoryPublishDraftRepo,
  publishDraft,
  type DraftRecord,
  type PublishDraftDeps,
} from './dictionary.engineeringParameter.publishDraft.handler.js';

function makeDeps(seed: DraftRecord[] = []): PublishDraftDeps {
  let counter = 0;
  return {
    repo: createInMemoryPublishDraftRepo(seed),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  };
}

describe('dictionary.engineeringParameter.publishDraft', () => {
  it('publishes a draft and returns a receipt', async () => {
    const deps = makeDeps([
      { draftId: 'draft-1', status: 'draft', version: 1 },
    ]);

    const result = await publishDraft(
      { draftId: 'draft-1', idempotencyKey: 'idem-1' },
      deps,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('published');
      expect(result.data.draftId).toBe('draft-1');
      expect(result.data.version).toBe(2);
      expect(result.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.data.receiptId).toBe('receipt-1');
    }
  });

  it('rejects invalid input', async () => {
    const deps = makeDeps();

    const missingDraft = await publishDraft(
      { idempotencyKey: 'idem-1' },
      deps,
    );
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) {
      expect(missingDraft.error.code).toBe('INVALID_INPUT');
    }

    const notObject = await publishDraft('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_INPUT');
    }
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = makeDeps([
      { draftId: 'draft-1', status: 'draft', version: 1 },
    ]);

    const first = await publishDraft(
      { draftId: 'draft-1', idempotencyKey: 'idem-1' },
      deps,
    );
    const second = await publishDraft(
      { draftId: 'draft-1', idempotencyKey: 'idem-1' },
      deps,
    );

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.resultKind).toBe('already_published');
      expect(second.data.receiptId).toBe(first.data.receiptId);
      expect(second.data.version).toBe(first.data.version);
    }
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const deps = makeDeps();

    const result = await publishDraft(
      { draftId: 'missing', idempotencyKey: 'idem-x' },
      deps,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DRAFT_NOT_FOUND');
    }
  });
});
