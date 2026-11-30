import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  isHandlerError,
  type DraftRecord,
  type ReviseDraftResult,
} from './engineering.route.reviseDraft.handler.js';

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    version: 1,
    payload: { title: 'initial', qty: 10 },
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeHandler() {
  const deps = createInMemoryDeps();
  let counter = 0;
  const handler = createReviseDraftHandler({
    ...deps,
    newId: () => `id-${++counter}`,
    now: () => new Date('2024-02-02T03:04:05.000Z'),
  });
  return { handler, deps };
}

describe('engineering.route.reviseDraft', () => {
  it('revises an existing draft on the happy path', async () => {
    const { handler, deps } = makeHandler();
    await deps.saveDraft(seedDraft());

    const resp = await handler({
      draftId: 'draft-1',
      baseVersion: 1,
      patch: { qty: 25 },
      idempotencyKey: 'key-happy',
    });

    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    const data: ReviseDraftResult = resp.data;
    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.version).toBe(2);
    expect(data.idempotencyKey).toBe('key-happy');
    expect(data.revisedAt).toBe('2024-02-02T03:04:05.000Z');

    const stored = await deps.loadDraft('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.version).toBe(2);
    expect(stored?.payload).toEqual({ title: 'initial', qty: 25 });
  });

  it('rejects invalid arguments', async () => {
    const { handler, deps } = makeHandler();
    await deps.saveDraft(seedDraft());

    const missingDraftId = await handler({ baseVersion: 1, patch: {} });
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) {
      expect(missingDraftId.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({
      draftId: 'draft-1',
      baseVersion: 0,
      patch: {},
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const badPatch = await handler({
      draftId: 'draft-1',
      baseVersion: 1,
      patch: [1, 2, 3],
    });
    expect(badPatch.ok).toBe(false);
    if (!badPatch.ok) {
      expect(badPatch.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(isHandlerError(notObject.error)).toBe(true);
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler, deps } = makeHandler();
    await deps.saveDraft(seedDraft());

    const payload = {
      draftId: 'draft-1',
      baseVersion: 1,
      patch: { qty: 42 },
      idempotencyKey: 'key-dup',
    };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);

    const stored = await deps.loadDraft('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('reports version conflict and missing draft', async () => {
    const { handler, deps } = makeHandler();
    await deps.saveDraft(seedDraft());

    const conflict = await handler({
      draftId: 'draft-1',
      baseVersion: 5,
      patch: { qty: 1 },
      idempotencyKey: 'key-conflict',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
    }

    const missing = await handler({
      draftId: 'draft-unknown',
      baseVersion: 1,
      patch: { qty: 1 },
      idempotencyKey: 'key-missing',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('DRAFT_NOT_FOUND');
    }
  });
});
