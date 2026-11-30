import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type AgreementDraftRecord,
  type HandlerDeps,
} from './supplier.agreement.reviseDraft.handler.js';

function seedDraft(deps: HandlerDeps, overrides: Partial<AgreementDraftRecord> = {}): AgreementDraftRecord {
  const draft: AgreementDraftRecord = {
    agreementId: 'agr-1',
    draftVersion: 1,
    title: 'Original Title',
    content: 'Original Content',
    effectiveDate: '2024-01-01',
    expiryDate: '2024-12-31',
    updatedAt: '2023-12-01T00:00:00.000Z',
    ...overrides,
  };
  void deps.agreementRepo.saveDraft(draft);
  return draft;
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agreementId: 'agr-1',
    draftVersion: 1,
    idempotencyKey: 'idem-1',
    operatorId: 'op-1',
    patch: { title: 'Revised Title' },
    ...overrides,
  };
}

describe('supplier.agreement.reviseDraft handler', () => {
  it('revises a draft on the happy path', async () => {
    const deps = createInMemoryDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.agreementId).toBe('agr-1');
    expect(result.data.draftVersion).toBe(2);
    expect(result.data.idempotencyKey).toBe('idem-1');
    expect(result.data.receiptId.length).toBeGreaterThan(0);

    const stored = await deps.agreementRepo.findDraft('agr-1');
    expect(stored?.title).toBe('Revised Title');
    expect(stored?.draftVersion).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const missingKey = await handler(validRequest({ idempotencyKey: '' }));
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler(validRequest({ draftVersion: 0 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler(validRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.code).toBe('INVALID_ARGUMENT');

    const badDate = await handler(validRequest({ patch: { effectiveDate: '2024/01/01' } }));
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('replays the same response for duplicate submissions', async () => {
    const deps = createInMemoryDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.draftVersion).toBe(first.data.draftVersion);

    const stored = await deps.agreementRepo.findDraft('agr-1');
    expect(stored?.draftVersion).toBe(2);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = createInMemoryDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler(validRequest({ patch: { title: 'Different Title' } }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports not found and version conflicts', async () => {
    const deps = createInMemoryDeps();
    const handler = createReviseDraftHandler(deps);

    const notFound = await handler(validRequest());
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.code).toBe('AGREEMENT_NOT_FOUND');

    seedDraft(deps, { draftVersion: 3 });
    const conflict = await handler(validRequest({ idempotencyKey: 'idem-2' }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('VERSION_CONFLICT');
  });
});
