import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftRequest,
} from './rule.route_required.reviseDraft.handler.js';

const seed: DraftRecord[] = [
  { draftId: 'draft-1', version: 1, routeRequired: false, note: 'initial' },
];

function buildHandler() {
  let counter = 0;
  const deps = createInMemoryDeps(seed);
  deps.newId = () => `receipt-${++counter}`;
  return createReviseDraftHandler(deps);
}

function validReq(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    patch: { routeRequired: true, note: 'revised' },
    expectedVersion: 1,
    ...overrides,
  };
}

describe('rule.route_required.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const handler = buildHandler();
    const res = await handler(validReq());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('revised');
    expect(res.value.version).toBe(2);
    expect(res.value.routeRequired).toBe(true);
    expect(res.value.note).toBe('revised');
    expect(res.value.idempotencyKey).toBe('idem-1');
    expect(res.value.receiptId).toBe('receipt-1');
  });

  it('rejects invalid arguments', async () => {
    const handler = buildHandler();
    const missingDraft = await handler({ idempotencyKey: 'k', patch: { note: 'x' } });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) expect(missingDraft.code).toBe('INVALID_ARGUMENT');

    const badPatch = await handler({ draftId: 'draft-1', idempotencyKey: 'k', patch: {} });
    expect(badPatch.ok).toBe(false);
    if (!badPatch.ok) expect(badPatch.code).toBe('INVALID_ARGUMENT');

    const badType = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'k',
      patch: { routeRequired: 'yes' },
    });
    expect(badType.ok).toBe(false);
    if (!badType.ok) expect(badType.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler(validReq({ expectedVersion: -1 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions', async () => {
    const handler = buildHandler();
    const first = await handler(validReq());
    const second = await handler(validReq());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value).toEqual(first.value);
    expect(second.value.receiptId).toBe(first.value.receiptId);
  });

  it('rejects idempotency key reuse with different payload', async () => {
    const handler = buildHandler();
    const first = await handler(validReq());
    expect(first.ok).toBe(true);
    const conflict = await handler(validReq({ patch: { note: 'other' } }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports version conflict and missing draft', async () => {
    const handler = buildHandler();
    const conflict = await handler(validReq({ expectedVersion: 99 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('VERSION_CONFLICT');

    const missing = await handler(validReq({ draftId: 'nope', idempotencyKey: 'idem-x' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('DRAFT_NOT_FOUND');
  });
});
