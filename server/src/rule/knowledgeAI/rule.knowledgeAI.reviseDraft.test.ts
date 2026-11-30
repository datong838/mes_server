import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  createInMemoryIdempotencyRepo,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftResponse,
} from './rule.knowledgeAI.reviseDraft.handler.js';

function buildHandler(seed: DraftRecord[] = []) {
  let counter = 0;
  return createReviseDraftHandler({
    draftRepo: createInMemoryDraftRepo(seed),
    idempotencyRepo: createInMemoryIdempotencyRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  });
}

const seedDraft: DraftRecord = {
  draftId: 'draft-1',
  revision: 1,
  content: 'initial content',
  updatedAt: '2023-12-31T00:00:00.000Z',
};

describe('rule.knowledgeAI.reviseDraft', () => {
  it('revises an existing draft on the happy path', () => {
    const handler = buildHandler([seedDraft]);
    const result = handler({
      draftId: 'draft-1',
      idempotencyKey: 'key-1',
      instruction: 'make it concise',
      baseRevision: 1,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.revision).toBe(2);
    expect(result.data.content).toContain('make it concise');
    expect(result.data.receiptId).toBe('receipt-1');
    expect(result.data.revisedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', () => {
    const handler = buildHandler([seedDraft]);
    const missing = handler({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('INVALID_ARGUMENT');

    const badRevision = handler({
      draftId: 'draft-1',
      idempotencyKey: 'key-2',
      instruction: 'x',
      baseRevision: -1,
    });
    expect(badRevision.ok).toBe(false);
    if (badRevision.ok) return;
    expect(badRevision.code).toBe('INVALID_ARGUMENT');

    const notObject = handler(null);
    expect(notObject.ok).toBe(false);
  });

  it('replays the same response for a duplicate idempotencyKey', () => {
    const handler = buildHandler([seedDraft]);
    const payload = {
      draftId: 'draft-1',
      idempotencyKey: 'key-dup',
      instruction: 'tighten wording',
      baseRevision: 1,
    };
    const first = handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.revision).toBe(first.data.revision);
    const firstData: ReviseDraftResponse = first.data;
    expect(second.data.content).toBe(firstData.content);
  });

  it('reports DRAFT_NOT_FOUND and REVISION_CONFLICT', () => {
    const handler = buildHandler([seedDraft]);
    const missing = handler({
      draftId: 'nope',
      idempotencyKey: 'key-missing',
      instruction: 'x',
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('DRAFT_NOT_FOUND');

    const conflict = handler({
      draftId: 'draft-1',
      idempotencyKey: 'key-conflict',
      instruction: 'x',
      baseRevision: 99,
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('REVISION_CONFLICT');
  });
});
