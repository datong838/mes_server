import { describe, expect, it } from 'vitest';
import {
  confirmCommercialPrice,
  createInMemoryReceiptRepo,
  validateRequest,
  type ReceiptRecord,
} from './receipt.confirmCommercialPrice.handler.js';

function seedReceipt(overrides: Partial<ReceiptRecord> = {}): ReceiptRecord {
  return {
    receiptId: 'RCPT-0001',
    status: 'PENDING_COMMERCIAL_PRICE',
    commercialPrice: null,
    currency: null,
    confirmedAt: null,
    operatorId: null,
    idempotencyKey: null,
    ...overrides,
  };
}

const fixedClock = { now: () => new Date('2024-05-01T10:00:00.000Z') };

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    receiptId: 'RCPT-0001',
    commercialPrice: 1234.56,
    currency: 'CNY',
    idempotencyKey: 'idem-key-0001',
    operatorId: 'user-42',
    ...overrides,
  };
}

describe('receipt.confirmCommercialPrice', () => {
  it('confirms commercial price on happy path', async () => {
    const repo = createInMemoryReceiptRepo([seedReceipt()]);
    const result = await confirmCommercialPrice(validBody(), { repo, clock: fixedClock });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.receiptId).toBe('RCPT-0001');
    expect(result.data.commercialPrice).toBe(1234.56);
    expect(result.data.currency).toBe('CNY');
    expect(result.data.status).toBe('COMMERCIAL_PRICE_CONFIRMED');
    expect(result.data.confirmedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.replayed).toBe(false);

    const stored = await repo.findById('RCPT-0001');
    expect(stored?.status).toBe('COMMERCIAL_PRICE_CONFIRMED');
    expect(stored?.commercialPrice).toBe(1234.56);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = createInMemoryReceiptRepo([seedReceipt()]);

    const badPrice = await confirmCommercialPrice(validBody({ commercialPrice: -1 }), { repo });
    expect(badPrice.ok).toBe(false);
    if (!badPrice.ok) expect(badPrice.error.code).toBe('INVALID_ARGUMENT');

    const badCurrency = await confirmCommercialPrice(validBody({ currency: 'cny' }), { repo });
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');

    const missingKey = await confirmCommercialPrice(validBody({ idempotencyKey: '' }), { repo });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const notObject = validateRequest('nope');
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent on repeated submission with same key', async () => {
    const repo = createInMemoryReceiptRepo([seedReceipt()]);
    const first = await confirmCommercialPrice(validBody(), { repo, clock: fixedClock });
    expect(first.ok).toBe(true);

    const second = await confirmCommercialPrice(validBody(), { repo, clock: fixedClock });
    expect(second.ok).toBe(true);
    if (!second.ok || !first.ok) return;
    expect(second.data.replayed).toBe(true);
    expect(second.data.confirmedAt).toBe(first.data.confirmedAt);
    expect(second.data.commercialPrice).toBe(first.data.commercialPrice);
  });

  it('returns RECEIPT_NOT_FOUND for unknown receipt', async () => {
    const repo = createInMemoryReceiptRepo([]);
    const result = await confirmCommercialPrice(validBody(), { repo });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('RECEIPT_NOT_FOUND');
  });

  it('rejects idempotency key reused by another receipt', async () => {
    const repo = createInMemoryReceiptRepo([
      seedReceipt({
        receiptId: 'RCPT-0002',
        status: 'COMMERCIAL_PRICE_CONFIRMED',
        commercialPrice: 10,
        currency: 'USD',
        confirmedAt: '2024-04-01T00:00:00.000Z',
        operatorId: 'user-1',
        idempotencyKey: 'idem-key-0001',
      }),
      seedReceipt(),
    ]);
    const result = await confirmCommercialPrice(validBody(), { repo });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});
