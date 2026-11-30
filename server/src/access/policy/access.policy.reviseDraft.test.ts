import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  handler,
  reviseDraft,
  validateRequest,
} from './access.policy.reviseDraft.handler.js';
import type {
  DraftRecord,
  HandlerDeps,
  ReviseDraftRequest,
  ReviseDraftResponse,
} from './access.policy.reviseDraft.handler.js';

function seedDraft(deps: HandlerDeps, overrides: Partial<DraftRecord> = {}): DraftRecord {
  const record: DraftRecord = {
    draftId: 'draft-1',
    version: 1,
    name: 'initial',
    description: 'initial description',
    rules: [{ effect: 'allow', action: 'read', resource: 'doc' }],
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
  deps.drafts.save(record);
  return record;
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    expectedVersion: 1,
    patch: { name: 'renamed' },
    idempotencyKey: 'idem-1',
    actorId: 'actor-1',
    ...overrides,
  };
}

function fixedDeps(): HandlerDeps {
  const deps = createInMemoryDeps();
  let seq = 0;
  deps.now = () => new Date('2024-05-01T12:00:00.000Z');
  deps.newId = () => {
    seq += 1;
    return `receipt-fixed-${seq}`;
  };
  return deps;
}

describe('access.policy.reviseDraft', () => {
  it('revises a draft on the happy path', () => {
    const deps = fixedDeps();
    seedDraft(deps);

    const result = handler(baseRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const data: ReviseDraftResponse = result.data;
    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.version).toBe(2);
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.revisedAt).toBe('2024-05-01T12:00:00.000Z');
    expect(data.receiptId).toBe('receipt-fixed-1');

    const stored = deps.drafts.get('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.name).toBe('renamed');
    expect(stored?.version).toBe(2);
  });

  it('reports unchanged when the patch does not alter the draft', () => {
    const deps = fixedDeps();
    seedDraft(deps);

    const result = reviseDraft(
      baseRequest({ patch: { name: 'initial', description: 'initial description' } }),
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.resultKind).toBe('unchanged');
    expect(result.data.version).toBe(1);
  });

  it('rejects invalid requests with INVALID_REQUEST', () => {
    const deps = fixedDeps();
    seedDraft(deps);

    const missingDraftId = handler({ ...baseRequest(), draftId: '' }, deps);
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) {
      expect(missingDraftId.code).toBe('INVALID_REQUEST');
    }

    const badVersion = handler({ ...baseRequest(), expectedVersion: -1 }, deps);
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.code).toBe('INVALID_REQUEST');
    }

    const emptyPatch = handler({ ...baseRequest(), patch: {} }, deps);
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) {
      expect(emptyPatch.code).toBe('INVALID_REQUEST');
    }

    const badRule = handler(
      { ...baseRequest(), patch: { rules: [{ effect: 'maybe', action: 'read', resource: 'doc' }] } },
      deps,
    );
    expect(badRule.ok).toBe(false);
    if (!badRule.ok) {
      expect(badRule.code).toBe('INVALID_REQUEST');
    }

    const notObject = validateRequest('nope');
    expect(notObject.ok).toBe(false);
  });

  it('returns DRAFT_NOT_FOUND and VERSION_CONFLICT appropriately', () => {
    const deps = fixedDeps();
    seedDraft(deps);

    const notFound = handler(baseRequest({ draftId: 'missing' }), deps);
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.code).toBe('DRAFT_NOT_FOUND');
    }

    const conflict = handler(baseRequest({ expectedVersion: 7 }), deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('VERSION_CONFLICT');
    }
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', () => {
    const deps = fixedDeps();
    seedDraft(deps);

    const first = handler(baseRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    const second = handler(baseRequest({ patch: { name: 'different' } }), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }

    expect(second.data).toEqual(first.data);
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(2);

    const stored = deps.drafts.get('draft-1');
    expect(stored?.name).toBe('renamed');
    expect(stored?.version).toBe(2);
  });
});
