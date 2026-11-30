import { describe, expect, it } from 'vitest';

import {
  InMemoryReviseDraftRepo,
  createReviseDraftHandler,
  validateReviseDraftRequest,
  type DraftRecord,
  type ReviseDraftRequest,
} from './quality.samplingMethodAvailability.reviseDraft.handler.js';

const FIXED_NOW = new Date('2024-05-01T08:00:00.000Z');

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-001',
    version: 3,
    samplingMethodCode: 'SM-AQL-01',
    availabilityScope: 'incoming-inspection',
    effectiveFrom: '2024-01-01',
    effectiveTo: null,
    remark: 'initial',
    updatedAt: '2024-04-01T00:00:00.000Z',
  };
}

function buildRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-001',
    idempotencyKey: 'idem-001',
    expectedVersion: 3,
    operatorId: 'user-42',
    patch: { availabilityScope: 'final-inspection', remark: 'scope adjusted' },
    ...overrides,
  };
}

function buildHandler() {
  const repo = new InMemoryReviseDraftRepo();
  repo.seedDraft(seedDraft());
  let counter = 0;
  const handler = createReviseDraftHandler({
    repo,
    now: () => FIXED_NOW,
    newId: () => {
      counter += 1;
      return `receipt-${counter}`;
    },
  });
  return { repo, handler };
}

describe('quality.samplingMethodAvailability.reviseDraft', () => {
  it('revises an existing draft and returns a receipt', async () => {
    const { repo, handler } = buildHandler();

    const result = await handler(buildRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.draftId).toBe('draft-001');
    expect(result.value.version).toBe(4);
    expect(result.value.idempotencyKey).toBe('idem-001');
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.revisedAt).toBe(FIXED_NOW.toISOString());

    const stored = await repo.findDraft('draft-001');
    expect(stored?.version).toBe(4);
    expect(stored?.availabilityScope).toBe('final-inspection');
    expect(stored?.remark).toBe('scope adjusted');
    expect(stored?.samplingMethodCode).toBe('SM-AQL-01');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const missingKey = await handler({ ...buildRequest(), idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
      expect(missingKey.error.details?.field).toBe('idempotencyKey');
    }

    const badVersion = await handler({ ...buildRequest(), expectedVersion: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler({ ...buildRequest(), patch: {} });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');

    const badDate = await handler({ ...buildRequest(), patch: { effectiveFrom: '2024-13-40' } });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { repo, handler } = buildHandler();
    const request = buildRequest();

    const first = await handler(request);
    const second = await handler(request);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value).toEqual(first.value);

    const stored = await repo.findDraft('draft-001');
    expect(stored?.version).toBe(4);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const { handler } = buildHandler();

    const first = await handler(buildRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler(buildRequest({ patch: { remark: 'different' } }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports DRAFT_NOT_FOUND and VERSION_CONFLICT', async () => {
    const { handler } = buildHandler();

    const notFound = await handler(buildRequest({ draftId: 'draft-404' }));
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe('DRAFT_NOT_FOUND');

    const conflict = await handler(buildRequest({ idempotencyKey: 'idem-002', expectedVersion: 2 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('VERSION_CONFLICT');
  });

  it('validates request shape via the exported validator', () => {
    const ok = validateReviseDraftRequest(buildRequest());
    expect(ok.ok).toBe(true);

    const bad = validateReviseDraftRequest({ ...buildRequest(), operatorId: '' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('INVALID_ARGUMENT');
  });
});
