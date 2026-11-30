import { describe, expect, it } from 'vitest';

import {
  InMemoryAllocationRepo,
  createCancelAllocationHandler,
  validateCancelAllocationRequest,
  type CancelAllocationResponse,
  type PaymentAllocationRecord,
} from './payment.cancelAllocation.handler.js';

function seedRecord(overrides: Partial<PaymentAllocationRecord> = {}): PaymentAllocationRecord {
  return {
    allocationId: 'alloc_0001',
    paymentId: 'pay_0001',
    invoiceId: 'inv_0001',
    amountCents: 12500,
    currency: 'CNY',
    status: 'ALLOCATED',
    version: 1,
    cancelledAt: null,
    cancelReason: null,
    ...overrides,
  };
}

function buildHandler(record: PaymentAllocationRecord = seedRecord()) {
  const repo = new InMemoryAllocationRepo();
  repo.seed(record);
  const handler = createCancelAllocationHandler({
    repo,
    now: () => new Date('2024-05-01T10:00:00.000Z'),
    newTraceId: () => 'trace-fixed',
  });
  return { repo, handler };
}

describe('payment.cancelAllocation handler', () => {
  it('cancels an allocated payment allocation (happy path)', async () => {
    const { handler } = buildHandler();
    const result = await handler({
      allocationId: 'alloc_0001',
      reason: 'customer refund',
      idempotencyKey: 'idem-key-0001',
    });

    expect(result.status).toBe(200);
    expect(result.traceId).toBe('trace-fixed');
    const body = result.body as CancelAllocationResponse;
    expect(body.status).toBe('CANCELLED');
    expect(body.version).toBe(2);
    expect(body.cancelledAt).toBe('2024-05-01T10:00:00.000Z');
    expect(body.idempotentReplay).toBe(false);
  });

  it('rejects invalid request payloads with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const missing = await handler({ allocationId: 'alloc_0001', reason: 'x' });
    expect(missing.status).toBe(400);
    expect((missing.body as { code: string }).code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler({
      allocationId: 'alloc_0001',
      reason: 'x',
      idempotencyKey: 'idem-key-0002',
      expectedVersion: -3,
    });
    expect(badVersion.status).toBe(400);
    expect((badVersion.body as { code: string }).code).toBe('INVALID_ARGUMENT');

    expect(() => validateCancelAllocationRequest(null)).toThrowError(/request body must be an object/);
  });

  it('is idempotent on repeated submission with the same idempotency key', async () => {
    const { handler } = buildHandler();
    const payload = {
      allocationId: 'alloc_0001',
      reason: 'customer refund',
      idempotencyKey: 'idem-key-0003',
    };

    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstBody = first.body as CancelAllocationResponse;
    const secondBody = second.body as CancelAllocationResponse;
    expect(firstBody.idempotentReplay).toBe(false);
    expect(secondBody.idempotentReplay).toBe(true);
    expect(secondBody.version).toBe(firstBody.version);
    expect(secondBody.cancelledAt).toBe(firstBody.cancelledAt);
  });

  it('returns NOT_FOUND for unknown allocation and CONFLICT on stale version', async () => {
    const { handler } = buildHandler();

    const notFound = await handler({
      allocationId: 'alloc_9999',
      reason: 'refund',
      idempotencyKey: 'idem-key-0004',
    });
    expect(notFound.status).toBe(404);
    expect((notFound.body as { code: string }).code).toBe('NOT_FOUND');

    const conflict = await handler({
      allocationId: 'alloc_0001',
      reason: 'refund',
      idempotencyKey: 'idem-key-0005',
      expectedVersion: 7,
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body as { code: string }).code).toBe('CONFLICT');
  });
});
