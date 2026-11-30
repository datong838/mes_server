import { describe, it, expect, beforeEach } from 'vitest';
import {
  reviseDraft,
  handler,
  isHandlerError,
  type DraftRecord,
  type ReviseDraftDeps,
  type ReviseDraftResponse,
} from './quality.inspection.reviseDraft.handler.js';

interface Harness {
  deps: ReviseDraftDeps;
  drafts: Map<string, DraftRecord>;
  receipts: Map<string, ReviseDraftResponse>;
}

function draftKey(inspectionId: string, draftId: string): string {
  return `${inspectionId}::${draftId}`;
}

function makeHarness(seed?: DraftRecord): Harness {
  const drafts = new Map<string, DraftRecord>();
  const receipts = new Map<string, ReviseDraftResponse>();
  if (seed) {
    drafts.set(draftKey(seed.inspectionId, seed.draftId), { ...seed });
  }
  let counter = 0;
  const deps: ReviseDraftDeps = {
    loadDraft: async (inspectionId, draftId) => {
      const found = drafts.get(draftKey(inspectionId, draftId));
      return found ? { ...found } : null;
    },
    saveDraft: async (record) => {
      drafts.set(draftKey(record.inspectionId, record.draftId), { ...record });
    },
    findReceipt: async (idempotencyKey) => receipts.get(idempotencyKey) ?? null,
    saveReceipt: async (response) => {
      receipts.set(response.idempotencyKey, { ...response });
    },
    newId: () => {
      counter += 1;
      return `receipt-${counter}`;
    },
  };
  return { deps, drafts, receipts };
}

const seedDraft: DraftRecord = {
  inspectionId: 'insp-1',
  draftId: 'draft-1',
  revision: 1,
  items: [
    { itemId: 'i-1', value: 10 },
    { itemId: 'i-2', value: 20, remark: 'ok' },
  ],
  remark: 'initial',
};

describe('quality.inspection.reviseDraft', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = makeHarness(seedDraft);
  });

  it('revises a draft on the happy path', async () => {
    const result = await reviseDraft(
      {
        inspectionId: 'insp-1',
        draftId: 'draft-1',
        idempotencyKey: 'idem-1',
        revision: 1,
        patch: {
          items: [{ itemId: 'i-1', value: 15, remark: 'updated' }],
          remark: 'revised',
        },
      },
      harness.deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.revision).toBe(2);
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.idempotencyKey).toBe('idem-1');

    const stored = harness.drafts.get(draftKey('insp-1', 'draft-1'));
    expect(stored).toBeDefined();
    if (!stored) return;
    expect(stored.revision).toBe(2);
    expect(stored.remark).toBe('revised');
    expect(stored.items[0]).toEqual({ itemId: 'i-1', value: 15, remark: 'updated' });
    expect(stored.items[1]).toEqual({ itemId: 'i-2', value: 20, remark: 'ok' });
  });

  it('rejects invalid arguments', async () => {
    const missingKey = await reviseDraft(
      { inspectionId: 'insp-1', draftId: 'draft-1', revision: 1, patch: {} },
      harness.deps,
    );
    expect(missingKey.ok).toBe(false);
    if (missingKey.ok) return;
    expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await reviseDraft(
      {
        inspectionId: 'insp-1',
        draftId: 'draft-1',
        idempotencyKey: 'idem-x',
        revision: 0,
        patch: {},
      },
      harness.deps,
    );
    expect(badRevision.ok).toBe(false);
    if (badRevision.ok) return;
    expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const badItem = await reviseDraft(
      {
        inspectionId: 'insp-1',
        draftId: 'draft-1',
        idempotencyKey: 'idem-y',
        revision: 1,
        patch: { items: [{ itemId: 'i-1', value: 'nope' }] },
      },
      harness.deps,
    );
    expect(badItem.ok).toBe(false);
    if (badItem.ok) return;
    expect(badItem.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await reviseDraft(null, harness.deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions', async () => {
    const body = {
      inspectionId: 'insp-1',
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      revision: 1,
      patch: { remark: 'first' },
    };
    const first = await handler({ body }, harness.deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler({ body }, harness.deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.revision).toBe(first.value.revision);

    const stored = harness.drafts.get(draftKey('insp-1', 'draft-1'));
    expect(stored?.revision).toBe(2);

    const conflict = await reviseDraft(
      {
        inspectionId: 'insp-1',
        draftId: 'draft-other',
        idempotencyKey: 'idem-dup',
        revision: 1,
        patch: {},
      },
      harness.deps,
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports revision conflict and not found', async () => {
    const stale = await reviseDraft(
      {
        inspectionId: 'insp-1',
        draftId: 'draft-1',
        idempotencyKey: 'idem-stale',
        revision: 99,
        patch: {},
      },
      harness.deps,
    );
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error.code).toBe('REVISION_CONFLICT');

    const missing = await reviseDraft(
      {
        inspectionId: 'insp-1',
        draftId: 'draft-missing',
        idempotencyKey: 'idem-missing',
        revision: 1,
        patch: {},
      },
      harness.deps,
    );
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('NOT_FOUND');
  });

  it('narrows handler errors with a generic guard', () => {
    const err = { code: 'NOT_FOUND' as const, message: 'x' };
    const value = { ok: true as const };
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError(value)).toBe(false);
  });
});
