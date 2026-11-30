import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftRequest,
} from './rule.priceTax.reviseDraft.handler.js';

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    version: 1,
    taxRate: 0.13,
    priceIncluded: true,
    remark: 'initial',
  };
}

function baseRequest(): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 1,
    patch: { taxRate: 0.09, remark: 'revised' },
  };
}

describe('rule.priceTax.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);
    const res = await handler(baseRequest());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.resultKind).toBe('revised');
      expect(res.data.version).toBe(2);
      expect(res.data.taxRate).toBe(0.09);
      expect(res.data.remark).toBe('revised');
      expect(res.data.priceIncluded).toBe(true);
      expect(res.data.idempotencyKey).toBe('idem-1');
      expect(typeof res.data.receiptId).toBe('string');
    }
    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(2);
    expect(stored?.taxRate).toBe(0.09);
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const missingId = await handler({ ...baseRequest(), draftId: '' });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.code).toBe('INVALID_ARGUMENT');
    }

    const badRate = await handler({ ...baseRequest(), patch: { taxRate: 2 } });
    expect(badRate.ok).toBe(false);
    if (!badRate.ok) {
      expect(badRate.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({ ...baseRequest(), expectedVersion: -1 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);
    const req = baseRequest();

    const first = await handler(req);
    const second = await handler(req);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.receiptId).toBe(first.data.receiptId);
      expect(second.data.version).toBe(first.data.version);
      expect(second.data.resultKind).toBe('revised');
    }

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(2);

    const conflict = await handler({ ...req, patch: { taxRate: 0.05 } });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('reports version conflict and not found', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const stale = await handler({ ...baseRequest(), expectedVersion: 5 });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.code).toBe('VERSION_CONFLICT');
    }

    const missing = await handler({ ...baseRequest(), draftId: 'draft-x', idempotencyKey: 'idem-x' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('NOT_FOUND');
    }
  });

  it('returns unchanged when patch matches current values', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);
    const res = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-same',
      expectedVersion: 1,
      patch: { taxRate: 0.13, priceIncluded: true, remark: 'initial' },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.resultKind).toBe('unchanged');
      expect(res.data.version).toBe(1);
    }
  });
});
