import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftRequest,
} from './rule.quality_applicability.reviseDraft.handler.js';

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 3,
    applicabilityScope: 'line-A',
    qualityGateRef: 'gate-1',
    notes: 'initial',
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedRevision: 3,
    operatorId: 'user-1',
    patch: { notes: 'revised notes' },
    ...overrides,
  };
}

describe('rule.quality_applicability.reviseDraft', () => {
  it('revises a draft on the happy path', () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const result = handler(baseRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('draft_revised');
    expect(result.data.draftId).toBe('draft-1');
    expect(result.data.revision).toBe(4);
    expect(result.data.appliedFields).toEqual(['notes']);
    expect(result.data.idempotencyKey).toBe('idem-1');
    expect(result.data.receiptId.length).toBeGreaterThan(0);

    const stored = deps.draftRepo.findById('draft-1');
    expect(stored?.notes).toBe('revised notes');
    expect(stored?.revision).toBe(4);
  });

  it('rejects invalid arguments', () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const missingKey = handler({ ...baseRequest(), idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (missingKey.ok) return;
    expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const badRevision = handler({ ...baseRequest(), expectedRevision: -1 });
    expect(badRevision.ok).toBe(false);
    if (badRevision.ok) return;
    expect(badRevision.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = handler({ ...baseRequest(), patch: {} });
    expect(emptyPatch.ok).toBe(false);
    if (emptyPatch.ok) return;
    expect(emptyPatch.code).toBe('INVALID_ARGUMENT');

    const notObject = handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const first = handler(baseRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = handler(baseRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.revision).toBe(first.data.revision);
    expect(deps.draftRepo.findById('draft-1')?.revision).toBe(4);

    const conflicting = handler(baseRequest({ patch: { notes: 'different' } }));
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) return;
    expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports missing draft and revision conflicts', () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const notFound = handler(baseRequest({ draftId: 'draft-x' }));
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.code).toBe('DRAFT_NOT_FOUND');

    const conflict = handler(baseRequest({ expectedRevision: 1 }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('REVISION_CONFLICT');
  });
});
