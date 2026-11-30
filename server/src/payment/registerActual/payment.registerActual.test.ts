import { describe, expect, it } from 'vitest';

import {
  createPaymentService,
  createRegisterActualHandler,
  validateRegisterActualRequest,
  type ActualRegistrationRecord,
  type PaymentRecord,
  type PaymentRepo,
  type RegisterActualRequest,
} from './payment.registerActual.handler.js';

class InMemoryPaymentRepo implements PaymentRepo {
  private readonly payments = new Map<string, PaymentRecord>();
  private readonly registrations = new Map<string, ActualRegistrationRecord>();

  constructor(payments: readonly PaymentRecord[]) {
    for (const p of payments) {
      this.payments.set(p.paymentId, p);
    }
  }

  async findPayment(paymentId: string): Promise<PaymentRecord | undefined> {
    return this.payments.get(paymentId);
  }

  async findRegistrationByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ActualRegistrationRecord | undefined> {
    return this.registrations.get(idempotencyKey);
  }

  async saveRegistration(
    idempotencyKey: string,
    record: ActualRegistrationRecord,
  ): Promise<void> {
    this.registrations.set(idempotencyKey, record);
  }

  registrationCount(): number {
    return this.registrations.size;
  }
}

const PAYMENT: PaymentRecord = {
  paymentId: 'pay-001',
  expectedAmount: 1000,
  currency: 'USD',
  status: 'PENDING',
};

function validRequest(overrides: Partial<RegisterActualRequest> = {}): RegisterActualRequest {
  return {
    paymentId: 'pay-001',
    actualAmount: 980.5,
    currency: 'USD',
    paidAt: '2024-05-01T10:00:00Z',
    method: 'BANK_TRANSFER',
    reference: 'TX-123',
    idempotencyKey: 'idem-001',
    ...overrides,
  };
}

describe('payment.registerActual validation', () => {
  it('accepts a well-formed request', () => {
    const result = validateRegisterActualRequest(validRequest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.paymentId).toBe('pay-001');
      expect(result.value.actualAmount).toBe(980.5);
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', () => {
    const result = validateRegisterActualRequest({
      paymentId: '',
      actualAmount: -1,
      currency: 'usd',
      paidAt: 'not-a-date',
      method: 'BITCOIN',
      idempotencyKey: '',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects non-object payloads', () => {
    const result = validateRegisterActualRequest(null);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects out-of-range amounts', () => {
    const result = validateRegisterActualRequest(validRequest({ actualAmount: 0 }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('AMOUNT_OUT_OF_RANGE');
    }
  });
});

describe('payment.registerActual service', () => {
  it('registers actual payment on the happy path', async () => {
    const repo = new InMemoryPaymentRepo([PAYMENT]);
    const service = createPaymentService(repo);
    const result = await service.registerActual(validRequest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('REGISTERED');
      expect(result.value.idempotentReplay).toBe(false);
      expect(result.value.actualAmount).toBe(980.5);
    }
    expect(repo.registrationCount()).toBe(1);
  });

  it('returns PAYMENT_NOT_FOUND for unknown payment', async () => {
    const repo = new InMemoryPaymentRepo([]);
    const service = createPaymentService(repo);
    const result = await service.registerActual(validRequest({ paymentId: 'missing' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('PAYMENT_NOT_FOUND');
    }
  });

  it('replays idempotently for duplicate submission', async () => {
    const repo = new InMemoryPaymentRepo([PAYMENT]);
    const service = createPaymentService(repo);
    const first = await service.registerActual(validRequest());
    const second = await service.registerActual(validRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.idempotentReplay).toBe(true);
      expect(second.value.registeredAt).toBe(first.value.registeredAt);
    }
    expect(repo.registrationCount()).toBe(1);
  });

  it('rejects idempotency key reuse with different payload', async () => {
    const repo = new InMemoryPaymentRepo([PAYMENT]);
    const service = createPaymentService(repo);
    await service.registerActual(validRequest());
    const conflict = await service.registerActual(validRequest({ actualAmount: 500 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});

describe('payment.registerActual handler', () => {
  it('orchestrates validation and service on happy path', async () => {
    const repo = new InMemoryPaymentRepo([PAYMENT]);
    const handler = createRegisterActualHandler({ repo, newTraceId: () => 'trace-1' });
    const envelope = await handler(validRequest());
    expect(envelope.traceId).toBe('trace-1');
    expect(envelope.result.ok).toBe(true);
  });

  it('short-circuits invalid input without touching repo', async () => {
    const repo = new InMemoryPaymentRepo([PAYMENT]);
    const handler = createRegisterActualHandler({ repo });
    const envelope = await handler({ paymentId: 'pay-001' });
    expect(envelope.result.ok).toBe(false);
    if (!envelope.result.ok) {
      expect(envelope.result.error.code).toBe('INVALID_ARGUMENT');
    }
    expect(repo.registrationCount()).toBe(0);
  });

  it('handles duplicate submission idempotently through handler', async () => {
    const repo = new InMemoryPaymentRepo([PAYMENT]);
    const handler = createRegisterActualHandler({ repo });
    const first = await handler(validRequest());
    const second = await handler(validRequest());
    expect(first.result.ok).toBe(true);
    expect(second.result.ok).toBe(true);
    if (second.result.ok) {
      expect(second.result.value.idempotentReplay).toBe(true);
    }
    expect(repo.registrationCount()).toBe(1);
  });
});
