import { describe, expect, it } from 'vitest';
import {
  SubcontractError,
  createConfirmReceiptPricingHandler,
  type ConfirmReceiptPricingInput,
  type ConfirmReceiptPricingRecord,
  type ReceiptPricingRepo,
} from './subcontract.confirmReceiptPricing.handler.js';

interface StoredEntry {
  key: string;
  record: ConfirmReceiptPricingRecord;
}

function createFakeRepo(options?: {
  receiptExists?: boolean;
  receiptStatus?: string;
  orderId?: string;
}): ReceiptPricingRepo & { entries: StoredEntry[] } {
  const entries: StoredEntry[] = [];
  const receiptExists = options?.receiptExists ?? true;
  const receiptStatus = options?.receiptStatus ?? 'RECEIVED';
  const orderId = options?.orderId ?? 'SO-1';

  return {
    entries,
    async findByIdempotencyKey(tenantId: string, idempotencyKey: string) {
      const hit = entries.find((e) => e.key === `${tenantId}::${idempotencyKey}`);
      return hit ? hit.record : null;
    },
    async findReceipt(tenantId: string, receiptId: string) {
      if (!receiptExists) {
        return null;
      }
      return { receiptId, subcontractOrderId: orderId, status: receiptStatus };
    },
    async insert(record: ConfirmReceiptPricingRecord, idempotencyKey: string) {
      entries.push({ key: `${record.tenantId}::${idempotencyKey}`, record });
    },
  };
}

function baseInput(overrides: Partial<ConfirmReceiptPricingInput> = {}): ConfirmReceiptPricingInput {
  return {
    tenantId: 'T-1',
    receiptId: 'R-1',
    subcontractOrderId: 'SO-1',
    currency: 'CNY',
    lines: [
      { lineId: 'L1', materialCode: 'M-001', receivedQty: 10, unitPrice: 12.5 },
      { lineId: 'L2', materialCode: 'M-002', receivedQty: 3, unitPrice: 7.25 },
    ],
    remark: 'first pricing',
    operatorId: 'U-9',
    idempotencyKey: 'IDEM-1',
    ...overrides,
  };
}

function fixedDeps(repo: ReceiptPricingRepo) {
  let seq = 0;
  return {
    repo,
    newId: () => `ID-${++seq}`,
    now: () => new Date('2024-05-01T00:00:00.000Z'),
  };
}

describe('subcontract.confirmReceiptPricing', () => {
  it('confirms receipt pricing and computes amounts', async () => {
    const repo = createFakeRepo();
    const handler = createConfirmReceiptPricingHandler(fixedDeps(repo));

    const result = await handler(baseInput());

    expect(result.idempotentReplay).toBe(false);
    expect(result.record.status).toBe('CONFIRMED');
    expect(result.record.totalAmount).toBe(146.75);
    expect(result.record.lines).toHaveLength(2);
    expect(result.record.lines[0]?.amount).toBe(125);
    expect(result.record.lines[1]?.amount).toBe(21.75);
    expect(result.record.confirmedBy).toBe('U-9');
    expect(result.record.confirmedAt).toBe('2024-05-01T00:00:00.000Z');
    expect(repo.entries).toHaveLength(1);
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const repo = createFakeRepo();
    const handler = createConfirmReceiptPricingHandler(fixedDeps(repo));

    await expect(handler(baseInput({ lines: [] }))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    await expect(
      handler(
        baseInput({
          lines: [{ lineId: 'L1', materialCode: 'M-001', receivedQty: -1, unitPrice: 10 }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(handler(baseInput({ idempotencyKey: '' }))).rejects.toBeInstanceOf(SubcontractError);
    expect(repo.entries).toHaveLength(0);
  });

  it('replays idempotently for the same idempotency key', async () => {
    const repo = createFakeRepo();
    const handler = createConfirmReceiptPricingHandler(fixedDeps(repo));

    const first = await handler(baseInput());
    const second = await handler(baseInput());

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(repo.entries).toHaveLength(1);
  });

  it('rejects idempotency key reuse across different receipts', async () => {
    const repo = createFakeRepo();
    const handler = createConfirmReceiptPricingHandler(fixedDeps(repo));

    await handler(baseInput());

    await expect(handler(baseInput({ receiptId: 'R-2' }))).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });

  it('returns NOT_FOUND when receipt is missing', async () => {
    const repo = createFakeRepo({ receiptExists: false });
    const handler = createConfirmReceiptPricingHandler(fixedDeps(repo));

    await expect(handler(baseInput())).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
