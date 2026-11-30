import { describe, expect, it } from 'vitest';
import {
  createInMemoryBillSplitRepo,
  handleBillSplit,
  isBillSplitError,
  type BillRecord,
  type BillSplitDeps,
  type BillSplitRequest,
} from './bill.split.handler.js';

function makeDeps(bills: BillRecord[]): BillSplitDeps {
  let counter = 0;
  return {
    repo: createInMemoryBillSplitRepo(bills),
    newId: () => `split-${(counter += 1)}`,
  };
}

function baseRequest(overrides?: Partial<BillSplitRequest>): BillSplitRequest {
  return {
    billId: 'bill-1',
    idempotencyKey: 'idem-1',
    splits: [
      { itemId: 'item-a', amount: 60 },
      { itemId: 'item-b', amount: 40 },
    ],
    ...overrides,
  };
}

const openBill: BillRecord = { billId: 'bill-1', amount: 100, status: 'OPEN' };

describe('bill.split handler', () => {
  it('splits a bill successfully when amounts match', async () => {
    const deps = makeDeps([openBill]);
    const outcome = await handleBillSplit(deps, baseRequest());
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.billId).toBe('bill-1');
      expect(outcome.value.parentAmount).toBe(100);
      expect(outcome.value.splits).toHaveLength(2);
      expect(outcome.value.splits[0]?.amount).toBe(60);
      expect(outcome.value.splits[1]?.amount).toBe(40);
      expect(outcome.value.idempotencyKey).toBe('idem-1');
    }
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([openBill]);
    const outcome = await handleBillSplit(deps, {
      billId: '',
      idempotencyKey: 'idem-x',
      splits: [],
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects when split total does not match bill amount', async () => {
    const deps = makeDeps([openBill]);
    const outcome = await handleBillSplit(
      deps,
      baseRequest({ splits: [{ itemId: 'item-a', amount: 50 }] }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('SPLIT_AMOUNT_MISMATCH');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps([openBill]);
    const first = await handleBillSplit(deps, baseRequest());
    const second = await handleBillSplit(deps, baseRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.splits.map((s) => s.splitId)).toEqual(
        first.value.splits.map((s) => s.splitId),
      );
    }
  });

  it('reports BILL_NOT_FOUND for unknown bill', async () => {
    const deps = makeDeps([]);
    const outcome = await handleBillSplit(deps, baseRequest());
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('BILL_NOT_FOUND');
    }
  });

  it('narrows errors with the generic type guard', () => {
    const err = { code: 'INVALID_ARGUMENT', message: 'x' } as const;
    expect(isBillSplitError(err)).toBe(true);
    expect(isBillSplitError({ foo: 1 })).toBe(false);
  });
});
