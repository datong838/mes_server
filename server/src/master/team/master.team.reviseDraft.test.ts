import { describe, expect, it } from 'vitest';
import {
  createInMemoryReviseDraftRepo,
  createReviseDraftHandler,
  isHandlerError,
  type DraftRecord,
  type ReviseDraftResponse,
} from './master.team.reviseDraft.handler.js';

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 1,
    payload: { name: 'team-a', members: [] },
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeHandler() {
  let counter = 0;
  const repo = createInMemoryReviseDraftRepo([seedDraft()]);
  const handler = createReviseDraftHandler({
    repo,
    newId: () => `receipt-${++counter}`,
    now: () => new Date('2024-02-01T00:00:00.000Z'),
  });
  return { handler, repo };
}

describe('master.team.reviseDraft handler', () => {
  it('revises a draft on the happy path', async () => {
    const { handler, repo } = makeHandler();
    const resp = await handler({
      draftId: 'draft-1',
      revision: 2,
      patch: { name: 'team-b' },
      idempotencyKey: 'key-1',
    });

    expect(isHandlerError(resp)).toBe(false);
    const ok = resp as ReviseDraftResponse;
    expect(ok.ok).toBe(true);
    expect(ok.resultKind).toBe('revised');
    expect(ok.draftId).toBe('draft-1');
    expect(ok.revision).toBe(2);
    expect(ok.idempotencyKey).toBe('key-1');
    expect(ok.receiptId).toBe('receipt-1');
    expect(ok.revisedAt).toBe('2024-02-01T00:00:00.000Z');

    const stored = await repo.findDraft('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.revision).toBe(2);
    expect(stored?.payload.name).toBe('team-b');
    expect(stored?.payload.members).toEqual([]);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = makeHandler();

    const missingDraftId = await handler({ revision: 2, patch: { name: 'x' } });
    expect(isHandlerError(missingDraftId)).toBe(true);
    if (isHandlerError(missingDraftId)) {
      expect(missingDraftId.code).toBe('INVALID_ARGUMENT');
    }

    const badRevision = await handler({ draftId: 'draft-1', revision: 0, patch: { name: 'x' } });
    expect(isHandlerError(badRevision)).toBe(true);
    if (isHandlerError(badRevision)) {
      expect(badRevision.code).toBe('INVALID_ARGUMENT');
    }

    const emptyPatch = await handler({ draftId: 'draft-1', revision: 2, patch: {} });
    expect(isHandlerError(emptyPatch)).toBe(true);
    if (isHandlerError(emptyPatch)) {
      expect(emptyPatch.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(isHandlerError(notObject)).toBe(true);
    if (isHandlerError(notObject)) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler, repo } = makeHandler();
    const payload = {
      draftId: 'draft-1',
      revision: 2,
      patch: { name: 'team-c' },
      idempotencyKey: 'key-dup',
    };

    const first = await handler(payload);
    expect(isHandlerError(first)).toBe(false);
    const firstOk = first as ReviseDraftResponse;

    const second = await handler(payload);
    expect(isHandlerError(second)).toBe(false);
    const secondOk = second as ReviseDraftResponse;

    expect(secondOk.receiptId).toBe(firstOk.receiptId);
    expect(secondOk.revision).toBe(firstOk.revision);
    expect(secondOk.revisedAt).toBe(firstOk.revisedAt);

    const stored = await repo.findDraft('draft-1');
    expect(stored?.revision).toBe(2);
    expect(stored?.payload.name).toBe('team-c');
  });

  it('reports DRAFT_NOT_FOUND and REVISION_CONFLICT', async () => {
    const { handler } = makeHandler();

    const notFound = await handler({ draftId: 'missing', revision: 2, patch: { name: 'x' } });
    expect(isHandlerError(notFound)).toBe(true);
    if (isHandlerError(notFound)) {
      expect(notFound.code).toBe('DRAFT_NOT_FOUND');
    }

    const conflict = await handler({ draftId: 'draft-1', revision: 5, patch: { name: 'x' } });
    expect(isHandlerError(conflict)).toBe(true);
    if (isHandlerError(conflict)) {
      expect(conflict.code).toBe('REVISION_CONFLICT');
    }
  });
});
