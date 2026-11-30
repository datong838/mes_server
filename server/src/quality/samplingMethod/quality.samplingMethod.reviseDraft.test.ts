import { describe, expect, it } from 'vitest';
import {
  InMemoryDraftRepo,
  InMemoryReceiptRepo,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftRequest,
} from './quality.samplingMethod.reviseDraft.handler.js';

function seedDraft(overrides?: Partial<DraftRecord>): DraftRecord {
  return {
    draftId: 'draft-1',
    version: 1,
    name: 'Default Sampling',
    description: 'initial',
    samplingLevel: 'II',
    aql: 1.5,
    notes: '',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed?: DraftRecord[]) {
  const draftRepo = new InMemoryDraftRepo(seed ?? [seedDraft()]);
  const receiptRepo = new InMemoryReceiptRepo();
  let counter = 0;
  const handler = createReviseDraftHandler({
    draftRepo,
    receiptRepo,
    now: () => new Date('2024-02-01T00:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  });
  return { handler, draftRepo, receiptRepo };
}

function validRequest(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 1,
    operatorId: 'user-1',
    patch: { name: 'Revised Sampling', aql: 2.5 },
    ...overrides,
  };
}

describe('quality.samplingMethod.reviseDraft', () => {
  it('revises a draft on the happy path', () => {
    const { handler, draftRepo } = buildHandler();
    const result = handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.version).toBe(2);
    expect(result.value.draftId).toBe('draft-1');
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.receiptId).toBe('receipt-1');
    const stored = draftRepo.findById('draft-1');
    expect(stored?.name).toBe('Revised Sampling');
    expect(stored?.aql).toBe(2.5);
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments', () => {
    const { handler } = buildHandler();
    const missingKey = handler({ ...validRequest(), idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = handler({ ...validRequest(), expectedVersion: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = handler({ ...validRequest(), patch: {} });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');

    const badLevel = handler({ ...validRequest(), patch: { samplingLevel: 'IV' } });
    expect(badLevel.ok).toBe(false);
    if (!badLevel.ok) expect(badLevel.error.code).toBe('INVALID_ARGUMENT');

    const notObject = handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', () => {
    const { handler, draftRepo } = buildHandler();
    const first = handler(validRequest());
    expect(first.ok).toBe(true);
    const second = handler(validRequest());
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value).toEqual(first.value);
    expect(draftRepo.findById('draft-1')?.version).toBe(2);
  });

  it('reports version conflict and draft not found', () => {
    const { handler } = buildHandler();
    const conflict = handler(validRequest({ expectedVersion: 5 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const missing = handler(validRequest({ draftId: 'draft-x' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('returns unchanged when the patch matches current values', () => {
    const { handler } = buildHandler();
    const result = handler(validRequest({ patch: { name: 'Default Sampling' } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('unchanged');
    expect(result.value.version).toBe(1);
  });
});
