import { describe, it, expect, beforeEach } from 'vitest';
import {
  createDraft,
  InMemoryQuoteRepo,
  validateCreateDraftRequest,
  type CreateDraftDeps,
  type QuoteDraft,
} from './quote.createDraft.handler.js';

function makeDeps(): CreateDraftDeps {
  let seq = 0;
  return {
    repo: new InMemoryQuoteRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `id-${(seq += 1)}`,
  };
}

function validRequest(): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    customerId: 'cust-1',
    currency: 'USD',
    validUntil: '2024-12-31',
    idempotencyKey: 'idem-1',
    createdBy: 'user-1',
    lines: [
      { skuId: 'sku-a', quantity: 2, unitPrice: 10.5 },
      { skuId: 'sku-b', quantity: 1, unitPrice: 5 },
    ],
  };
}

describe('quote.createDraft', () => {
  let deps: CreateDraftDeps;

  beforeEach(() => {
    deps = makeDeps();
  });

  it('creates a draft quote on the happy path', async () => {
    const res = await createDraft(validRequest(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const draft: QuoteDraft = res.data;
    expect(draft.status).toBe('draft');
    expect(draft.tenantId).toBe('tenant-1');
    expect(draft.currency).toBe('USD');
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines[0]?.amount).toBe(21);
    expect(draft.lines[1]?.amount).toBe(5);
    expect(draft.totalAmount).toBe(26);
    expect(draft.validUntil).toBe('2024-12-31');
    expect(draft.version).toBe(1);
    expect(draft.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with proper error codes', async () => {
    const missing = await createDraft({ ...validRequest(), tenantId: '' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
      expect(missing.error.field).toBe('tenantId');
    }

    const badQty = await createDraft(
      { ...validRequest(), lines: [{ skuId: 'sku-a', quantity: 0, unitPrice: 1 }] },
      deps,
    );
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) expect(badQty.error.code).toBe('INVALID_QUANTITY');

    const badPrice = await createDraft(
      { ...validRequest(), lines: [{ skuId: 'sku-a', quantity: 1, unitPrice: -1 }] },
      deps,
    );
    expect(badPrice.ok).toBe(false);
    if (!badPrice.ok) expect(badPrice.error.code).toBe('INVALID_PRICE');

    const emptyLines = await createDraft({ ...validRequest(), lines: [] }, deps);
    expect(emptyLines.ok).toBe(false);
    if (!emptyLines.ok) expect(emptyLines.error.code).toBe('EMPTY_LINES');

    const mismatch = await createDraft(
      { ...validRequest(), lines: [{ skuId: 'sku-a', quantity: 1, unitPrice: 1, currency: 'EUR' }] },
      deps,
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe('CURRENCY_MISMATCH');

    const notObject = await createDraft('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const first = await createDraft(validRequest(), deps);
    expect(first.ok).toBe(true);
    const second = await createDraft(validRequest(), deps);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.quoteId).toBe(first.data.quoteId);
    expect(second.data.createdAt).toBe(first.data.createdAt);
    expect(second.data.totalAmount).toBe(first.data.totalAmount);

    const other = await createDraft({ ...validRequest(), idempotencyKey: 'idem-2' }, deps);
    expect(other.ok).toBe(true);
    if (!other.ok) return;
    expect(other.data.quoteId).not.toBe(first.data.quoteId);
  });

  it('validateCreateDraftRequest flags duplicate sku ids', () => {
    const res = validateCreateDraftRequest({
      ...validRequest(),
      lines: [
        { skuId: 'sku-a', quantity: 1, unitPrice: 1 },
        { skuId: 'sku-a', quantity: 2, unitPrice: 2 },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('DUPLICATE_SKU');
  });
});
