import { describe, expect, it } from 'vitest';
import {
  InMemoryQuotationRepo,
  registerQuotationHandler,
  validateRegisterQuotationRequest,
  type RegisterQuotationRequest,
} from './supplier.registerQuotation.handler.js';

function baseRequest(overrides: Partial<RegisterQuotationRequest> = {}): RegisterQuotationRequest {
  return {
    supplierId: 'sup-001',
    rfqId: 'rfq-100',
    currency: 'USD',
    unitPrice: 12.5,
    quantity: 4,
    validUntil: '2025-12-31',
    idempotencyKey: 'idem-abc-1',
    ...overrides,
  };
}

describe('supplier.registerQuotation handler', () => {
  it('registers a quotation on the happy path', async () => {
    const repo = new InMemoryQuotationRepo();
    const result = await registerQuotationHandler(baseRequest(), {
      repo,
      now: () => new Date('2025-01-01T00:00:00.000Z'),
      idFactory: () => 'quo-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.quotationId).toBe('quo-1');
    expect(result.data.totalAmount).toBe(50);
    expect(result.data.status).toBe('submitted');
    expect(result.data.createdAt).toBe('2025-01-01T00:00:00.000Z');
  });

  it('rejects invalid parameters', async () => {
    const badCurrency = await registerQuotationHandler(baseRequest({ currency: 'usd' }));
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');

    const badPrice = await registerQuotationHandler(baseRequest({ unitPrice: -1 }));
    expect(badPrice.ok).toBe(false);
    if (!badPrice.ok) expect(badPrice.error.code).toBe('INVALID_NUMBER');

    const missing = await registerQuotationHandler({ supplierId: 'sup-001' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('MISSING_FIELD');

    const badDate = await registerQuotationHandler(baseRequest({ validUntil: 'not-a-date' }));
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_DATE');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const repo = new InMemoryQuotationRepo();
    let counter = 0;
    const deps = {
      repo,
      now: () => new Date('2025-01-01T00:00:00.000Z'),
      idFactory: () => `quo-${++counter}`,
    };

    const first = await registerQuotationHandler(baseRequest(), deps);
    const second = await registerQuotationHandler(baseRequest(), deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.quotationId).toBe(first.data.quotationId);
    }
    expect(counter).toBe(1);
  });

  it('detects idempotency conflicts when payload differs', async () => {
    const repo = new InMemoryQuotationRepo();
    const deps = { repo, idFactory: () => 'quo-x' };

    const first = await registerQuotationHandler(baseRequest(), deps);
    expect(first.ok).toBe(true);

    const conflict = await registerQuotationHandler(baseRequest({ quantity: 9 }), deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('validateRegisterQuotationRequest rejects non-object input', () => {
    const result = validateRegisterQuotationRequest(null);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT');
  });
});
