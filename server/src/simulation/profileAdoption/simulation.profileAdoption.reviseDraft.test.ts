import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  createInMemoryReceiptRepo,
  createReviseDraftHandler,
  type DraftRecord,
  type HandlerResult,
  type ReviseDraftResponse,
} from './simulation.profileAdoption.reviseDraft.handler.js';

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 3,
    profileId: 'profile-a',
    adoptionMode: 'balanced',
    notes: 'initial',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeHandler(seed: DraftRecord = seedDraft()) {
  const draftRepo = createInMemoryDraftRepo();
  draftRepo.save(seed);
  const receiptRepo = createInMemoryReceiptRepo();
  let counter = 0;
  const handler = createReviseDraftHandler({
    draftRepo,
    receiptRepo,
    newId: () => `id-${++counter}`,
    now: () => '2024-02-02T00:00:00.000Z',
  });
  return { handler, draftRepo, receiptRepo };
}

function expectOk(result: HandlerResult): ReviseDraftResponse {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}`);
  }
  return result.value;
}

describe('simulation.profileAdoption.reviseDraft', () => {
  it('revises a draft and bumps revision', () => {
    const { handler, draftRepo } = makeHandler();
    const result = handler({
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { adoptionMode: 'strict', notes: 'tightened' },
    });
    const value = expectOk(result);
    expect(value.resultKind).toBe('revised');
    expect(value.revision).toBe(4);
    expect(value.draftId).toBe('draft-1');
    expect(value.updatedAt).toBe('2024-02-02T00:00:00.000Z');
    const stored = draftRepo.get('draft-1');
    expect(stored?.adoptionMode).toBe('strict');
    expect(stored?.notes).toBe('tightened');
    expect(stored?.revision).toBe(4);
  });

  it('rejects invalid arguments', () => {
    const { handler } = makeHandler();
    const missingDraft = handler({ baseRevision: 3, patch: {} });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) {
      expect(missingDraft.error.code).toBe('INVALID_ARGUMENT');
    }

    const badRevision = handler({ draftId: 'draft-1', baseRevision: -1, patch: {} });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) {
      expect(badRevision.error.code).toBe('INVALID_ARGUMENT');
    }

    const badMode = handler({
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { adoptionMode: 'wild' },
    });
    expect(badMode.ok).toBe(false);
    if (!badMode.ok) {
      expect(badMode.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', () => {
    const { handler, draftRepo } = makeHandler();
    const req = {
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { profileId: 'profile-b' },
      idempotencyKey: 'key-1',
    };
    const first = expectOk(handler(req));
    const second = expectOk(handler(req));
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.revision).toBe(first.revision);
    expect(second.idempotencyKey).toBe('key-1');
    expect(draftRepo.get('draft-1')?.revision).toBe(4);

    const conflicting = handler({
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { profileId: 'profile-c' },
      idempotencyKey: 'key-1',
    });
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('reports missing draft and revision conflict', () => {
    const { handler } = makeHandler();
    const missing = handler({ draftId: 'draft-x', baseRevision: 0, patch: {} });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('DRAFT_NOT_FOUND');
    }

    const conflict = handler({ draftId: 'draft-1', baseRevision: 1, patch: { notes: 'x' } });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('REVISION_CONFLICT');
    }
  });

  it('returns unchanged when patch matches current state', () => {
    const { handler } = makeHandler();
    const value = expectOk(
      handler({ draftId: 'draft-1', baseRevision: 3, patch: { adoptionMode: 'balanced' } }),
    );
    expect(value.resultKind).toBe('unchanged');
    expect(value.revision).toBe(3);
  });
});
