import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
} from './rule.profileAdoption.reviseDraft.handler.js';
import type {
  DraftRecord,
  ReviseDraftRequest,
} from './rule.profileAdoption.reviseDraft.handler.js';

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 3,
    profileId: 'profile-a',
    adoptionScope: 'scope-a',
    notes: 'initial notes',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function baseRequest(): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedRevision: 3,
    patch: { notes: 'updated notes' },
  };
}

describe('rule.profileAdoption.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler(baseRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.draftId).toBe('draft-1');
    expect(result.data.revision).toBe(4);
    expect(result.data.idempotencyKey).toBe('idem-1');
    expect(result.data.receiptId.length).toBeGreaterThan(0);

    const stored = deps.draftRepo.findById('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.notes).toBe('updated notes');
    expect(stored?.revision).toBe(4);
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const badKey = await handler({
      ...baseRequest(),
      idempotencyKey: '',
    });
    expect(badKey.ok).toBe(false);
    if (badKey.ok) {
      throw new Error('expected failure');
    }
    expect(badKey.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler({
      ...baseRequest(),
      expectedRevision: -1,
    });
    expect(badRevision.ok).toBe(false);
    if (badRevision.ok) {
      throw new Error('expected failure');
    }
    expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const badPatch = await handler({
      ...baseRequest(),
      patch: { profileId: '' },
    });
    expect(badPatch.ok).toBe(false);
    if (badPatch.ok) {
      throw new Error('expected failure');
    }
    expect(badPatch.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const first = await handler(baseRequest());
    const second = await handler(baseRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('expected success');
    }
    expect(second.data).toEqual(first.data);

    const stored = deps.draftRepo.findById('draft-1');
    expect(stored?.revision).toBe(4);
  });

  it('reports revision conflict and missing draft', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const conflict = await handler({
      ...baseRequest(),
      expectedRevision: 1,
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) {
      throw new Error('expected failure');
    }
    expect(conflict.error.code).toBe('REVISION_CONFLICT');

    const missing = await handler({
      ...baseRequest(),
      draftId: 'draft-missing',
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      throw new Error('expected failure');
    }
    expect(missing.error.code).toBe('DRAFT_NOT_FOUND');
  });
});
