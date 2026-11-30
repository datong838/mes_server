import { describe, expect, it } from 'vitest';

import {
  InMemoryRuleStore,
  handler,
  reviseDraft,
  validateRequest,
} from './rule.subcontractLoss.reviseDraft.handler.js';
import type {
  DraftRecord,
  ReviseDraftRequest,
  RuleStore,
} from './rule.subcontractLoss.reviseDraft.handler.js';

function seedDraft(store: RuleStore, overrides: Partial<DraftRecord> = {}): DraftRecord {
  const draft: DraftRecord = {
    draftId: 'draft-1',
    version: 1,
    status: 'draft',
    lossRatio: 0.2,
    lossAmount: 1000,
    remark: 'initial',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
  store.saveDraft(draft);
  return draft;
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 1,
    patch: { lossRatio: 0.35, remark: 'revised' },
    operatorId: 'op-1',
    ...overrides,
  };
}

describe('rule.subcontractLoss.reviseDraft', () => {
  it('revises an existing draft and returns a revised receipt', () => {
    const store = new InMemoryRuleStore();
    seedDraft(store);

    const result = handler(baseRequest(), store);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.draftId).toBe('draft-1');
    expect(result.data.version).toBe(2);
    expect(result.data.idempotencyKey).toBe('idem-1');
    expect(typeof result.data.receiptId).toBe('string');
    expect(result.data.receiptId.length).toBeGreaterThan(0);

    const stored = store.getDraft('draft-1');
    expect(stored).toBeDefined();
    if (stored === undefined) {
      throw new Error('expected stored draft');
    }
    expect(stored.version).toBe(2);
    expect(stored.lossRatio).toBe(0.35);
    expect(stored.remark).toBe('revised');
    expect(stored.lossAmount).toBe(1000);
  });

  it('rejects invalid request payloads with INVALID_REQUEST', () => {
    const store = new InMemoryRuleStore();
    seedDraft(store);

    const missingKey = handler(
      { draftId: 'draft-1', expectedVersion: 1, patch: { remark: 'x' }, operatorId: 'op-1' },
      store,
    );
    expect(missingKey.ok).toBe(false);
    if (missingKey.ok) {
      throw new Error('expected failure');
    }
    expect(missingKey.code).toBe('INVALID_REQUEST');

    const badRatio = handler(baseRequest({ patch: { lossRatio: 1.5 } }), store);
    expect(badRatio.ok).toBe(false);
    if (badRatio.ok) {
      throw new Error('expected failure');
    }
    expect(badRatio.code).toBe('INVALID_REQUEST');

    const emptyPatch = handler(baseRequest({ patch: {} }), store);
    expect(emptyPatch.ok).toBe(false);
    if (emptyPatch.ok) {
      throw new Error('expected failure');
    }
    expect(emptyPatch.code).toBe('INVALID_REQUEST');

    const notObject = validateRequest('nope');
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent for repeated submissions with the same key', () => {
    const store = new InMemoryRuleStore();
    seedDraft(store);

    const req = baseRequest();
    const first = reviseDraft(req, store);
    const second = reviseDraft(req, store);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('expected both successes');
    }
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);

    const stored = store.getDraft('draft-1');
    expect(stored).toBeDefined();
    if (stored === undefined) {
      throw new Error('expected stored draft');
    }
    expect(stored.version).toBe(2);
  });

  it('detects idempotency key reuse with a different payload', () => {
    const store = new InMemoryRuleStore();
    seedDraft(store);

    const first = reviseDraft(baseRequest(), store);
    expect(first.ok).toBe(true);

    const conflicting = reviseDraft(
      baseRequest({ patch: { lossAmount: 5000 } }),
      store,
    );
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) {
      throw new Error('expected failure');
    }
    expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports version conflict and missing draft', () => {
    const store = new InMemoryRuleStore();
    seedDraft(store);

    const stale = reviseDraft(baseRequest({ expectedVersion: 0 }), store);
    expect(stale.ok).toBe(false);
    if (stale.ok) {
      throw new Error('expected failure');
    }
    expect(stale.code).toBe('VERSION_CONFLICT');

    const missing = reviseDraft(baseRequest({ draftId: 'nope' }), store);
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      throw new Error('expected failure');
    }
    expect(missing.code).toBe('DRAFT_NOT_FOUND');
  });
});
