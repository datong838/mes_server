import { describe, expect, it } from 'vitest';
import {
  allocatePayment,
  paymentAllocateHandler,
  PaymentAllocateError,
  type AllocationRecord,
  type InvoiceRecord,
  type PaymentAllocateDeps,
  type PaymentAllocateRepo,
  type PaymentRecord,
} from './payment.allocate.handler.js';

interface MemoryStore {
  payments: PaymentRecord[];
  invoices: InvoiceRecord[];
  allocations: AllocationRecord[];
}

function createRepo(store: MemoryStore): PaymentAllocateRepo {
  return {
    async getPayment(tenantId: string, paymentId: string): Promise<PaymentRecord | null> {
      return store.payments.find((p) => p.tenantId === tenantId && p.paymentId === paymentId) ?? null;
    },
    async getInvoices(tenantId: string, invoiceIds: string[]): Promise<InvoiceRecord[]> {
      return store.invoices.filter((i) => i.tenantId === tenantId && invoiceIds.includes(i.invoiceId));
    },
    async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<AllocationRecord | null> {
      return (
        store.allocations.find((a) => a.tenantId === tenantId && a.idempotencyKey === idempotencyKey) ?? null
      );
    },
    async saveAllocation(record: AllocationRecord): Promise<void> {
      store.allocations.push(record);
    },
  };
}

function createDeps(): { deps: PaymentAllocateDeps; store: MemoryStore } {
  const store: MemoryStore = {
    payments: [
      { paymentId: 'pay-1', tenantId: 't-1', amount: 100, currency: 'USD', allocatedAmount: 0 },
    ],
    invoices: [
      { invoiceId: 'inv-1', tenantId: 't-1', amountDue: 40, currency: 'USD' },
      { invoiceId: 'inv-2', tenantId: 't-1', amountDue: 80, currency: 'USD' },
    ],
    allocations: [],
  };
  let seq = 0;
  const deps: PaymentAllocateDeps = {
    repo: createRepo(store),
    newId: () => `alloc-${(seq += 1)}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
  return { deps, store };
}

const validRequest = {
  tenantId: 't-1',
  paymentId: 'pay-1',
  invoiceIds: ['inv-1', 'inv-2'],
  amount: 100,
  currency: 'USD',
  idempotencyKey: 'idem-1',
};

describe('payment.allocate', () => {
  it('allocates payment across invoices (normal path)', async () => {
    const { deps, store } = createDeps();
    const result = await allocatePayment(deps, validRequest);

    expect(result.status).toBe('allocated');
    expect(result.allocatedAmount).toBe(100);
    expect(result.remainingAmount).toBe(0);
    expect(result.allocations).toEqual([
      { invoiceId: 'inv-1', amount: 40 },
      { invoiceId: 'inv-2', amount: 60 },
    ]);
    expect(result.idempotentReplay).toBe(false);
    expect(store.allocations).toHaveLength(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { deps } = createDeps();
    await expect(allocatePayment(deps, { ...validRequest, amount: -5 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(allocatePayment(deps, { ...validRequest, invoiceIds: [] })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(allocatePayment(deps, null)).rejects.toBeInstanceOf(PaymentAllocateError);

    const handlerResult = await paymentAllocateHandler(deps, { ...validRequest, currency: 'usd' });
    expect(handlerResult.ok).toBe(false);
    expect(handlerResult.status).toBe(400);
  });

  it('replays idempotent submissions and rejects conflicting payloads', async () => {
    const { deps, store } = createDeps();
    const first = await allocatePayment(deps, validRequest);
    const second = await allocatePayment(deps, validRequest);

    expect(second.allocationId).toBe(first.allocationId);
    expect(second.idempotentReplay).toBe(true);
    expect(store.allocations).toHaveLength(1);

    await expect(
      allocatePayment(deps, { ...validRequest, amount: 50 }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('returns partial status when invoices cannot absorb full amount', async () => {
    const { deps } = createDeps();
    const result = await allocatePayment(deps, {
      ...validRequest,
      invoiceIds: ['inv-1'],
      amount: 60,
      idempotencyKey: 'idem-partial',
    });
    expect(result.status).toBe('partial');
    expect(result.allocatedAmount).toBe(40);
    expect(result.remainingAmount).toBe(20);
  });
});
