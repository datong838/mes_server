import { describe, expect, it } from 'vitest';
import {
  CalculateDraftHandler,
  InMemoryDraftRepo,
  createCalculateDraftHandler,
  fingerprintRequest,
  type CalculateDraftRequest,
} from './cost.calculateDraft.handler.js';

const fixedClock = (): Date => new Date('2024-01-01T00:00:00.000Z');

function baseRequest(overrides: Partial<CalculateDraftRequest> = {}): CalculateDraftRequest {
  return {
    tenantId: 'tenant-1',
    draftId: 'draft-1',
    currency: 'USD',
    idempotencyKey: 'idem-1',
    lines: [
      { lineId: 'l1', skuId: 'sku-1', quantity: 2, unitPrice: 10, currency: 'USD', taxRate: 0.1 },
      { lineId: 'l2', skuId: 'sku-2', quantity: 1, unitPrice: 5.5, currency: 'USD' },
    ],
    ...overrides,
  };
}

describe('cost.calculateDraft handler', () => {
  it('computes draft totals on the happy path', async () => {
    const handler = createCalculateDraftHandler(new InMemoryDraftRepo(), fixedClock);
    const result = await handler.handle(baseRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const value = result.value;
    expect(value.draftId).toBe('draft-1');
    expect(value.currency).toBe('USD');
    expect(value.lines).toHaveLength(2);
    expect(value.lines[0]).toMatchObject({
      lineId: 'l1',
      netAmount: 20,
      taxAmount: 2,
      grossAmount: 22,
    });
    expect(value.lines[1]).toMatchObject({
      lineId: 'l2',
      netAmount: 5.5,
      taxAmount: 0,
      grossAmount: 5.5,
    });
    expect(value.netTotal).toBe(25.5);
    expect(value.taxTotal).toBe(2);
    expect(value.grossTotal).toBe(27.5);
    expect(value.calculatedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = createCalculateDraftHandler(new InMemoryDraftRepo(), fixedClock);

    const emptyLines = await handler.handle(baseRequest({ lines: [] }));
    expect(emptyLines.ok).toBe(false);
    if (!emptyLines.ok) {
      expect(emptyLines.error.code).toBe('INVALID_ARGUMENT');
    }

    const badCurrency = await handler.handle(baseRequest({ currency: 'usd' }));
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) {
      expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');
    }

    const badQuantity = await handler.handle(
      baseRequest({
        lines: [
          { lineId: 'l1', skuId: 'sku-1', quantity: 0, unitPrice: 10, currency: 'USD' },
        ],
      }),
    );
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) {
      expect(badQuantity.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler.handle('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const repo = new InMemoryDraftRepo();
    const handler = new CalculateDraftHandler(repo, fixedClock);
    const req = baseRequest();

    const first = await handler.handle(req);
    const second = await handler.handle(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const handler = createCalculateDraftHandler(new InMemoryDraftRepo(), fixedClock);

    const first = await handler.handle(baseRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler.handle(baseRequest({ draftId: 'draft-2' }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('DUPLICATE_REQUEST');
    }
  });

  it('produces a stable request fingerprint', () => {
    const a = fingerprintRequest(baseRequest());
    const b = fingerprintRequest(baseRequest());
    const c = fingerprintRequest(baseRequest({ draftId: 'draft-9' }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
