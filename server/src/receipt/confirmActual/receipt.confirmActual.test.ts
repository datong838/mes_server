import { describe, expect, it } from 'vitest';
import {
  InMemoryReceiptRepo,
  ReceiptConfirmActualService,
  receiptConfirmActualHandler,
  type Clock,
  type ReceiptRecord,
} from './receipt.confirmActual.handler.js';

const RECEIPT_ID = '11111111-2222-3333-4444-555555555555';

const fixedClock: Clock = { now: () => new Date('2024-01-01T00:00:00.000Z') };

function seedDraft(): ReceiptRecord {
  return {
    receiptId: RECEIPT_ID,
    status: 'DRAFT',
    actualQty: 0,
    confirmedAt: null,
    idempotencyKey: null,
    remark: null,
  };
}

function makeService(seed: ReceiptRecord[] = [seedDraft()]): ReceiptConfirmActualService {
  return new ReceiptConfirmActualService(new InMemoryReceiptRepo(seed), fixedClock);
}

describe('receipt.confirmActual', () => {
  it('confirms a draft receipt on the happy path', async () => {
    const service = makeService();
    const result = await service.confirmActual({
      receiptId: RECEIPT_ID,
      actualQty: 12.5,
      operatorId: 'op-1',
      idempotencyKey: 'key-1',
      remark: 'ok',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('CONFIRMED');
      expect(result.value.actualQty).toBe(12.5);
      expect(result.value.confirmedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.value.idempotencyKey).toBe('key-1');
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const service = makeService();

    const badQty = await service.confirmActual({
      receiptId: RECEIPT_ID,
      actualQty: -1,
      operatorId: 'op-1',
      idempotencyKey: 'key-1',
    });
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) {
      expect(badQty.error.code).toBe('INVALID_ARGUMENT');
    }

    const badId = await service.confirmActual({
      receiptId: 'not-a-uuid',
      actualQty: 1,
      operatorId: 'op-1',
      idempotencyKey: 'key-1',
    });
    expect(badId.ok).toBe(false);
    if (!badId.ok) {
      expect(badId.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingKey = await service.confirmActual({
      receiptId: RECEIPT_ID,
      actualQty: 1,
      operatorId: 'op-1',
    });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const service = makeService();
    const payload = {
      receiptId: RECEIPT_ID,
      actualQty: 7,
      operatorId: 'op-1',
      idempotencyKey: 'key-dup',
    };

    const first = await service.confirmActual(payload);
    const second = await service.confirmActual(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
  });

  it('returns RECEIPT_ALREADY_CONFIRMED for a conflicting key', async () => {
    const service = makeService();
    await service.confirmActual({
      receiptId: RECEIPT_ID,
      actualQty: 3,
      operatorId: 'op-1',
      idempotencyKey: 'key-a',
    });

    const conflict = await service.confirmActual({
      receiptId: RECEIPT_ID,
      actualQty: 4,
      operatorId: 'op-1',
      idempotencyKey: 'key-b',
    });

    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('RECEIPT_ALREADY_CONFIRMED');
    }
  });

  it('maps errors to HTTP status codes in the handler', async () => {
    const service = makeService();
    const ctx = { service };

    const notFound = await receiptConfirmActualHandler(ctx, {
      receiptId: '99999999-8888-7777-6666-555555555555',
      actualQty: 1,
      operatorId: 'op-1',
      idempotencyKey: 'key-x',
    });
    expect(notFound.status).toBe(404);

    const invalid = await receiptConfirmActualHandler(ctx, { receiptId: RECEIPT_ID });
    expect(invalid.status).toBe(400);

    const ok = await receiptConfirmActualHandler(ctx, {
      receiptId: RECEIPT_ID,
      actualQty: 2,
      operatorId: 'op-1',
      idempotencyKey: 'key-ok',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('CONFIRMED');
  });
});
