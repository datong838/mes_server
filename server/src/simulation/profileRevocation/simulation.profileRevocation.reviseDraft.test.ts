import { describe, it, expect } from 'vitest';
import {
  createReviseDraftHandler,
  InMemoryReviseDraftRepo,
  type DraftRecord,
  type ReviseDraftRequest,
} from './simulation.profileRevocation.reviseDraft.handler.js';

function seedDraft(overrides?: Partial<DraftRecord>): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 1,
    reason: 'initial reason',
    effectiveAt: '2025-01-01T00:00:00Z',
    scope: ['profile:read'],
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeHandler(seed?: DraftRecord[]) {
  let counter = 0;
  const repo = new InMemoryReviseDraftRepo(seed ?? [seedDraft()]);
  const handler = createReviseDraftHandler({
    repo,
    now: () => new Date('2025-06-01T12:00:00Z'),
    newId: () => `receipt-${++counter}`,
  });
  return { handler, repo };
}

function baseReq(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    expectedRevision: 1,
    patch: { reason: 'updated reason' },
    idempotencyKey: 'idem-1',
    actor: 'user-1',
    ...overrides,
  };
}

describe('simulation.profileRevocation.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const { handler, repo } = makeHandler();
    const res = await handler(baseReq());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('revised');
    expect(res.data.revision).toBe(2);
    expect(res.data.draftId).toBe('draft-1');
    expect(res.data.idempotencyKey).toBe('idem-1');
    expect(res.data.receiptId).toBe('receipt-1');
    const stored = await repo.getDraft('draft-1');
    expect(stored?.reason).toBe('updated reason');
    expect(stored?.revision).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = makeHandler();
    const bad1 = await handler({ draftId: 'draft-1' });
    expect(bad1.ok).toBe(false);
    if (!bad1.ok) expect(bad1.code).toBe('INVALID_ARGUMENT');

    const bad2 = await handler(baseReq({ expectedRevision: -1 }));
    expect(bad2.ok).toBe(false);
    if (!bad2.ok) expect(bad2.code).toBe('INVALID_ARGUMENT');

    const bad3 = await handler(baseReq({ patch: {} }));
    expect(bad3.ok).toBe(false);
    if (!bad3.ok) expect(bad3.code).toBe('INVALID_ARGUMENT');

    const bad4 = await handler(baseReq({ patch: { effectiveAt: 'not-a-date' } }));
    expect(bad4.ok).toBe(false);
    if (!bad4.ok) expect(bad4.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler, repo } = makeHandler();
    const first = await handler(baseReq());
    const second = await handler(baseReq());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    const stored = await repo.getDraft('draft-1');
    expect(stored?.revision).toBe(2);
  });

  it('reports revision conflict and idempotency conflict', async () => {
    const { handler } = makeHandler();
    const conflict = await handler(baseReq({ expectedRevision: 99 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('REVISION_CONFLICT');

    const first = await handler(baseReq());
    expect(first.ok).toBe(true);
    const reused = await handler(baseReq({ patch: { reason: 'different' } }));
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.code).toBe('IDEMPOTENCY_CONFLICT');

    const missing = await handler(baseReq({ draftId: 'nope', idempotencyKey: 'idem-x' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('DRAFT_NOT_FOUND');
  });
});
