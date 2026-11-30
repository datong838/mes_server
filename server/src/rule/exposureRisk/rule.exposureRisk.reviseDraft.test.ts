import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  reviseDraft,
  validateRequest,
  type DraftRecord,
  type HandlerDeps,
  type ReviseDraftRequest,
} from './rule.exposureRisk.reviseDraft.handler.js';

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-1',
    version: 1,
    exposureLimit: 1000,
    riskLevel: 'low',
    note: 'initial',
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 1,
    patch: { exposureLimit: 2000, riskLevel: 'high' },
    operatorId: 'op-1',
    ...overrides,
  };
}

function makeDeps(): HandlerDeps {
  let counter = 0;
  const deps = createInMemoryDeps([seedDraft()]);
  deps.idGenerator = { next: () => `receipt-${++counter}` };
  return deps;
}

describe('rule.exposureRisk.reviseDraft', () => {
  it('revises a draft on the happy path', () => {
    const deps = makeDeps();
    const result = reviseDraft(validRequest(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.draftId).toBe('draft-1');
    expect(result.value.version).toBe(2);
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.receiptId).toBe('receipt-1');

    const stored = deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(2);
    expect(stored?.exposureLimit).toBe(2000);
    expect(stored?.riskLevel).toBe('high');
    expect(stored?.note).toBe('initial');
  });

  it('rejects invalid arguments', () => {
    const deps = makeDeps();
    const missingKey = reviseDraft(
      { draftId: 'draft-1', expectedVersion: 1, patch: { note: 'x' }, operatorId: 'op-1' },
      deps,
    );
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const badPatch = reviseDraft(validRequest({ patch: {} }), deps);
    expect(badPatch.ok).toBe(false);
    if (!badPatch.ok) expect(badPatch.error.code).toBe('INVALID_ARGUMENT');

    const badLevel = reviseDraft(
      validRequest({ patch: { riskLevel: 'extreme' as unknown as 'low' } }),
      deps,
    );
    expect(badLevel.ok).toBe(false);
    if (!badLevel.ok) expect(badLevel.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = reviseDraft(
      validRequest({ expectedVersion: -1 }),
      deps,
    );
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const notObject = validateRequest('nope');
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent for repeated submissions', () => {
    const deps = makeDeps();
    const first = reviseDraft(validRequest(), deps);
    expect(first.ok).toBe(true);
    const second = reviseDraft(validRequest(), deps);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value).toEqual(first.value);
    expect(deps.draftRepo.findById('draft-1')?.version).toBe(2);
  });

  it('detects version conflicts and missing drafts', () => {
    const deps = makeDeps();
    const conflict = reviseDraft(validRequest({ expectedVersion: 5 }), deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const missing = reviseDraft(validRequest({ draftId: 'draft-x' }), deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('rejects idempotency key reuse across drafts', () => {
    const deps = makeDeps();
    deps.draftRepo.save(seedDraft({ draftId: 'draft-2' }));
    const first = reviseDraft(validRequest(), deps);
    expect(first.ok).toBe(true);
    const reused = reviseDraft(validRequest({ draftId: 'draft-2' }), deps);
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
