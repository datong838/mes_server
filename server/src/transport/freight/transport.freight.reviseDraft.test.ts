import { describe, expect, it } from 'vitest';
import {
  createReviseDraftHandler,
  type FreightDraftRecord,
  type IdempotencyRecord,
  type ReviseDraftRequest,
} from './transport.freight.reviseDraft.handler.js';

function makeDraft(overrides: Partial<FreightDraftRecord> = {}): FreightDraftRecord {
  return {
    draftId: 'draft-1',
    version: 1,
    status: 'draft',
    operatorId: 'op-1',
    lines: [
      { lineNo: 1, description: 'base freight', quantity: 1, unitPrice: 100, currency: 'CNY' },
    ],
    totalAmount: 100,
    currency: 'CNY',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    expectedVersion: 1,
    idempotencyKey: 'idem-1',
    operatorId: 'op-1',
    remark: 'revise freight',
    lines: [
      { lineNo: 1, description: 'base freight', quantity: 2, unitPrice: 120, currency: 'cny' },
      { lineNo: 2, description: 'fuel surcharge', quantity: 1, unitPrice: 30, currency: 'CNY' },
    ],
    ...overrides,
  };
}

function setup(initial: FreightDraftRecord | null = makeDraft()) {
  const drafts = new Map<string, FreightDraftRecord>();
  if (initial) {
    drafts.set(initial.draftId, initial);
  }
  const idem = new Map<string, IdempotencyRecord>();
  let seq = 0;
  const handler = createReviseDraftHandler({
    draftRepo: {
      async findById(draftId) {
        return drafts.get(draftId) ?? null;
      },
      async save(record) {
        drafts.set(record.draftId, record);
      },
    },
    idempotencyRepo: {
      async find(key) {
        return idem.get(key) ?? null;
      },
      async save(record) {
        idem.set(record.idempotencyKey, record);
      },
    },
    newId: () => `receipt-${(seq += 1)}`,
    now: () => new Date('2024-02-01T10:00:00.000Z'),
  });
  return { handler, drafts, idem };
}

describe('transport.freight.reviseDraft', () => {
  it('revises a draft and returns the new version', async () => {
    const { handler, drafts } = setup();
    const res = await handler(makeRequest());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.draftId).toBe('draft-1');
    expect(res.data.version).toBe(2);
    expect(res.data.status).toBe('revised');
    expect(res.data.totalAmount).toBe(270);
    expect(res.data.currency).toBe('CNY');
    expect(res.data.resultKind).toBe('revised');
    expect(res.data.receiptId).toBe('receipt-1');
    expect(res.data.revisedAt).toBe('2024-02-01T10:00:00.000Z');
    expect(drafts.get('draft-1')?.version).toBe(2);
  });

  it('rejects invalid payloads with INVALID_ARGUMENT', async () => {
    const { handler } = setup();
    const bad = await handler({ draftId: '', expectedVersion: -1, idempotencyKey: '', lines: [] });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.error.code).toBe('INVALID_ARGUMENT');

    const badLine = await handler(
      makeRequest({
        lines: [{ lineNo: 1, description: '', quantity: 0, unitPrice: -5, currency: '' }],
      }),
    );
    expect(badLine.ok).toBe(false);
    if (badLine.ok) return;
    expect(badLine.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('replays the same idempotencyKey without applying twice', async () => {
    const { handler, drafts } = setup();
    const first = await handler(makeRequest());
    expect(first.ok).toBe(true);
    const second = await handler(makeRequest());
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);
    expect(drafts.get('draft-1')?.version).toBe(2);
  });

  it('rejects idempotencyKey reuse with a different payload', async () => {
    const { handler } = setup();
    const first = await handler(makeRequest());
    expect(first.ok).toBe(true);
    const conflict = await handler(makeRequest({ operatorId: 'op-2' }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports NOT_FOUND and VERSION_CONFLICT correctly', async () => {
    const missing = setup(null);
    const notFound = await missing.handler(makeRequest());
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.error.code).toBe('NOT_FOUND');

    const stale = setup();
    const conflict = await stale.handler(makeRequest({ expectedVersion: 5 }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const locked = setup(makeDraft({ status: 'confirmed' }));
    const lockedRes = await locked.handler(makeRequest());
    expect(lockedRes.ok).toBe(false);
    if (lockedRes.ok) return;
    expect(lockedRes.error.code).toBe('VERSION_CONFLICT');
  });
});
