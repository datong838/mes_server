import { describe, expect, it } from 'vitest';
import {
  BillError,
  InMemoryBillRepo,
  createReconcileMaturityHandler,
  validateRequest,
  type BillRecord,
  type ReconcileMaturityResponse,
} from './bill.reconcileMaturity.handler.js';

const FIXED_NOW = new Date('2024-06-01T10:00:00.000Z');

function makeBill(overrides: Partial<BillRecord> = {}): BillRecord {
  return {
    billId: 'bill-001',
    tenantId: 'tenant-a',
    billNo: 'BL-2024-0001',
    currency: 'CNY',
    faceAmount: 100000,
    maturityDate: '2024-06-01',
    status: 'MATURED',
    reconciledAt: null,
    version: 1,
    ...overrides,
  };
}

function makeRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-a',
    billId: 'bill-001',
    maturityDate: '2024-06-01',
    idempotencyKey: 'idem-001',
    operatorId: 'user-1',
    ...overrides,
  };
}

function setup(bill: BillRecord = makeBill()) {
  const repo = new InMemoryBillRepo();
  repo.seed(bill);
  const handler = createReconcileMaturityHandler({ repo, now: () => FIXED_NOW });
  return { repo, handler };
}

describe('bill.reconcileMaturity handler', () => {
  it('reconciles a matured bill on the happy path', async () => {
    const { handler, repo } = setup();
    const result = await handler.handle(makeRequest());

    expect(result.status).toBe(201);
    const body = result.body as ReconcileMaturityResponse;
    expect(body.billId).toBe('bill-001');
    expect(body.status).toBe('RECONCILED');
    expect(body.reconciledAt).toBe(FIXED_NOW.toISOString());
    expect(body.idempotentReplay).toBe(false);

    const persisted = await repo.findById('tenant-a', 'bill-001');
    expect(persisted?.status).toBe('RECONCILED');
    expect(persisted?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = setup();

    const missing = await handler.handle({ tenantId: 'tenant-a' });
    expect(missing.status).toBe(400);
    expect((missing.body as { code: string }).code).toBe('INVALID_ARGUMENT');

    const badDate = await handler.handle(makeRequest({ maturityDate: '2024-13-40' }));
    expect(badDate.status).toBe(400);
    expect((badDate.body as { code: string }).code).toBe('INVALID_ARGUMENT');

    expect(() => validateRequest(null)).toThrowError(BillError);
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const { handler } = setup();
    const first = await handler.handle(makeRequest());
    expect(first.status).toBe(201);

    const second = await handler.handle(makeRequest());
    expect(second.status).toBe(200);
    const body = second.body as ReconcileMaturityResponse;
    expect(body.idempotentReplay).toBe(true);
    expect(body.reconciledAt).toBe((first.body as ReconcileMaturityResponse).reconciledAt);
  });

  it('returns BILL_NOT_FOUND for unknown bill', async () => {
    const { handler } = setup();
    const result = await handler.handle(makeRequest({ billId: 'bill-404' }));
    expect(result.status).toBe(404);
    expect((result.body as { code: string }).code).toBe('BILL_NOT_FOUND');
  });

  it('returns BILL_NOT_MATURED when bill is still open', async () => {
    const { handler } = setup(makeBill({ status: 'OPEN' }));
    const result = await handler.handle(makeRequest());
    expect(result.status).toBe(422);
    expect((result.body as { code: string }).code).toBe('BILL_NOT_MATURED');
  });
});
