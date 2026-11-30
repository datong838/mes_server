import { describe, it, expect, beforeEach } from 'vitest';
import {
  createRecordCorrectionHandler,
  type CorrectionRecord,
  type PaymentRecord,
  type PaymentRepo,
  type CorrectionRepo,
} from './payment.recordCorrection.handler.js';

class InMemoryPaymentRepo implements PaymentRepo {
  private readonly payments = new Map<string, PaymentRecord>();

  seed(p: PaymentRecord): void {
    this.payments.set(`${p.tenantId}:${p.paymentId}`, p);
  }

  async findPayment(tenantId: string, paymentId: string): Promise<PaymentRecord | null> {
    return this.payments.get(`${tenantId}:${paymentId}`) ?? null;
  }
}

class InMemoryCorrectionRepo implements CorrectionRepo {
  readonly rows: CorrectionRecord[] = [];

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CorrectionRecord | null> {
    return (
      this.rows.find((r) => r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) ?? null
    );
  }

  async insertCorrection(record: CorrectionRecord): Promise<void> {
    this.rows.push(record);
  }
}

const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    paymentId: 'pay-1',
    correctionId: 'corr-1',
    reason: 'amount typo',
    correctedAmount: 120.5,
    currency: 'USD',
    operatorId: 'op-1',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('payment.recordCorrection handler', () => {
  let paymentRepo: InMemoryPaymentRepo;
  let correctionRepo: InMemoryCorrectionRepo;
  let handler: ReturnType<typeof createRecordCorrectionHandler>;

  beforeEach(() => {
    paymentRepo = new InMemoryPaymentRepo();
    correctionRepo = new InMemoryCorrectionRepo();
    paymentRepo.seed({
      paymentId: 'pay-1',
      tenantId: 'tenant-1',
      amount: 100,
      currency: 'USD',
      status: 'SETTLED',
    });
    handler = createRecordCorrectionHandler({
      paymentRepo,
      correctionRepo,
      clock: () => FIXED_NOW,
    });
  });

  it('applies a valid correction (happy path)', async () => {
    const result = await handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('APPLIED');
    expect(result.value.correctionId).toBe('corr-1');
    expect(result.value.correctedAmount).toBe(120.5);
    expect(result.value.appliedAt).toBe(FIXED_NOW.toISOString());
    expect(correctionRepo.rows).toHaveLength(1);
  });

  it('rejects invalid arguments', async () => {
    const missing = await handler(validRequest({ paymentId: '' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('INVALID_ARGUMENT');

    const badAmount = await handler(validRequest({ correctedAmount: -5 }));
    expect(badAmount.ok).toBe(false);
    if (!badAmount.ok) expect(badAmount.code).toBe('INVALID_ARGUMENT');

    const badCurrency = await handler(validRequest({ currency: 'usd' }));
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) expect(badCurrency.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');

    expect(correctionRepo.rows).toHaveLength(0);
  });

  it('is idempotent on duplicate submission', async () => {
    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.status).toBe('DUPLICATE');
    expect(second.value.correctionId).toBe(first.value.correctionId);
    expect(correctionRepo.rows).toHaveLength(1);
  });

  it('detects idempotency conflict with different payload', async () => {
    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflict = await handler(validRequest({ correctedAmount: 999 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(correctionRepo.rows).toHaveLength(1);
  });

  it('returns PAYMENT_NOT_FOUND for unknown payment', async () => {
    const result = await handler(validRequest({ paymentId: 'pay-missing' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PAYMENT_NOT_FOUND');
    expect(correctionRepo.rows).toHaveLength(0);
  });
});
