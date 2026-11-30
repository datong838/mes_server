import { describe, expect, it } from 'vitest';
import {
  createCancelEndorsementHandler,
  isBillError,
  type BillRecord,
  type BillRepo,
  type CancelEndorsementResponse,
} from './bill.cancelEndorsement.handler.js';

function makeRepo(initial: BillRecord[]): BillRepo {
  const bills = new Map<string, BillRecord>(initial.map((b) => [b.billId, b]));
  const idempotent = new Map<string, CancelEndorsementResponse>();
  return {
    async findBill(billId: string): Promise<BillRecord | null> {
      return bills.get(billId) ?? null;
    },
    async saveBill(bill: BillRecord): Promise<void> {
      bills.set(bill.billId, bill);
    },
    async findIdempotentResult(requestId: string): Promise<CancelEndorsementResponse | null> {
      return idempotent.get(requestId) ?? null;
    },
    async saveIdempotentResult(requestId: string, result: CancelEndorsementResponse): Promise<void> {
      idempotent.set(requestId, result);
    },
  };
}

function seedBill(): BillRecord {
  return {
    billId: 'BILL-1',
    status: 'ENDORSED',
    updatedAt: '2024-01-01T00:00:00.000Z',
    endorsements: [
      {
        endorsementId: 'END-1',
        billId: 'BILL-1',
        fromParty: 'A',
        toParty: 'B',
        endorsedAt: '2024-01-02T00:00:00.000Z',
        status: 'ACTIVE',
      },
    ],
  };
}

const fixedNow = () => new Date('2024-02-01T10:00:00.000Z');

describe('bill.cancelEndorsement handler', () => {
  it('cancels an active endorsement (normal path)', async () => {
    const repo = makeRepo([seedBill()]);
    const handler = createCancelEndorsementHandler({ repo, now: fixedNow });
    const result = await handler({
      billId: 'BILL-1',
      endorsementId: 'END-1',
      reason: 'wrong party',
      operatorId: 'OP-1',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.endorsementStatus).toBe('CANCELLED');
      expect(result.value.billStatus).toBe('ISSUED');
      expect(result.value.cancelledAt).toBe('2024-02-01T10:00:00.000Z');
    }
    const bill = await repo.findBill('BILL-1');
    expect(bill?.endorsements[0]?.status).toBe('CANCELLED');
    expect(bill?.status).toBe('ISSUED');
  });

  it('rejects invalid payload with INVALID_ARGUMENT', async () => {
    const repo = makeRepo([seedBill()]);
    const handler = createCancelEndorsementHandler({ repo, now: fixedNow });
    const result = await handler({ billId: '', endorsementId: 'END-1', reason: 'x' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(isBillError(result.error)).toBe(true);
      expect(result.error.code).toBe('INVALID_ARGUMENT');
      expect(result.error.details?.billId).toBeDefined();
      expect(result.error.details?.operatorId).toBeDefined();
    }
  });

  it('is idempotent for repeated requestId submissions', async () => {
    const repo = makeRepo([seedBill()]);
    const handler = createCancelEndorsementHandler({ repo, now: fixedNow });
    const payload = {
      billId: 'BILL-1',
      endorsementId: 'END-1',
      reason: 'wrong party',
      operatorId: 'OP-1',
      requestId: 'REQ-1',
    };
    const first = await handler(payload);
    const second = await handler(payload);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
  });

  it('reports ENDORSEMENT_ALREADY_CANCELLED on second distinct request', async () => {
    const repo = makeRepo([seedBill()]);
    const handler = createCancelEndorsementHandler({ repo, now: fixedNow });
    const first = await handler({
      billId: 'BILL-1',
      endorsementId: 'END-1',
      reason: 'r1',
      operatorId: 'OP-1',
    });
    expect(first.ok).toBe(true);
    const second = await handler({
      billId: 'BILL-1',
      endorsementId: 'END-1',
      reason: 'r2',
      operatorId: 'OP-1',
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('ENDORSEMENT_ALREADY_CANCELLED');
    }
  });
});
