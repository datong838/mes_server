import { describe, expect, it } from 'vitest';

import {
  InMemoryReverseExpenseRepo,
  createReverseExpenseHandler,
  type ExpenseRecord,
  type ReverseExpenseRequest,
} from './transport.freight.reverseExpense.handler.js';

function makeRepo(): InMemoryReverseExpenseRepo {
  const repo = new InMemoryReverseExpenseRepo();
  const expense: ExpenseRecord = {
    expenseId: 'EXP-001',
    amountCents: 10000,
    reversed: false,
    reversedAmountCents: 0,
  };
  repo.seedExpense(expense);
  return repo;
}

function makeHandler(repo: InMemoryReverseExpenseRepo) {
  let seq = 0;
  return createReverseExpenseHandler({
    repo,
    now: () => new Date('2024-05-01T00:00:00.000Z'),
    newReceiptId: () => {
      seq += 1;
      return `RCPT-${seq}`;
    },
  });
}

function baseRequest(overrides: Partial<ReverseExpenseRequest> = {}): ReverseExpenseRequest {
  return {
    expenseId: 'EXP-001',
    idempotencyKey: 'IDEM-001',
    reason: 'duplicate charge',
    operator: 'alice',
    ...overrides,
  };
}

describe('transport.freight.reverseExpense', () => {
  it('正常路径：全额冲销返回 SUCCESS 并写入幂等记录', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const resp = await handler(baseRequest());

    expect(resp.code).toBe('OK');
    expect(resp.data).toBeDefined();
    expect(resp.data?.resultKind).toBe('SUCCESS');
    expect(resp.data?.expenseId).toBe('EXP-001');
    expect(resp.data?.reversedAmountCents).toBe(10000);
    expect(resp.data?.reversedAt).toBe('2024-05-01T00:00:00.000Z');
    expect(resp.data?.receiptId).toBe('RCPT-1');

    const stored = await repo.findExpense('EXP-001');
    expect(stored?.reversed).toBe(true);
    expect(stored?.reversedAmountCents).toBe(10000);

    const idem = await repo.findIdempotency('IDEM-001');
    expect(idem).toBeDefined();
    expect(idem?.response.code).toBe('OK');
  });

  it('正常路径：部分冲销返回 REVERSED', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const resp = await handler(baseRequest({ amountCents: 4000 }));

    expect(resp.code).toBe('OK');
    expect(resp.data?.resultKind).toBe('REVERSED');
    expect(resp.data?.reversedAmountCents).toBe(4000);
  });

  it('参数非法：缺少 expenseId / 非法金额返回 INVALID_ARGUMENT', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const missing = await handler(baseRequest({ expenseId: '   ' }));
    expect(missing.code).toBe('INVALID_ARGUMENT');
    expect(missing.data).toBeUndefined();

    const badAmount = await handler(baseRequest({ amountCents: -5 }));
    expect(badAmount.code).toBe('INVALID_ARGUMENT');

    const overAmount = await handler(baseRequest({ amountCents: 999999 }));
    expect(overAmount.code).toBe('INVALID_ARGUMENT');

    const notFound = await handler(baseRequest({ expenseId: 'EXP-404' }));
    expect(notFound.code).toBe('NOT_FOUND');
  });

  it('重复提交（幂等）：同一 idempotencyKey 返回同一结果', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const first = await handler(baseRequest());
    const second = await handler(baseRequest());

    expect(first.code).toBe('OK');
    expect(second.code).toBe('OK');
    expect(second.data).toEqual(first.data);

    const conflict = await handler(baseRequest({ reason: 'different reason' }));
    expect(conflict.code).toBe('CONFLICT');
  });

  it('重复提交（幂等）：已冲销费用单再次冲销返回 ALREADY_REVERSED', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const first = await handler(baseRequest({ idempotencyKey: 'IDEM-A' }));
    expect(first.data?.resultKind).toBe('SUCCESS');

    const second = await handler(baseRequest({ idempotencyKey: 'IDEM-B' }));
    expect(second.code).toBe('OK');
    expect(second.data?.resultKind).toBe('ALREADY_REVERSED');
    expect(second.data?.reversedAmountCents).toBe(10000);
  });
});
