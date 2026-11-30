import { describe, expect, it } from 'vitest';
import {
  createTransferCustodyHandler,
  TransferCustodyErrorCode,
  type CashAccountRow,
  type CustodyAccountRow,
  type TransferCustodyRepo,
  type TransferCustodyRequest,
  type TransferRecordRow,
} from './cashAccount.transferCustody.handler.js';

interface InMemoryState {
  cash: Map<string, CashAccountRow>;
  custody: Map<string, CustodyAccountRow>;
  transfers: Map<string, TransferRecordRow>;
}

function createInMemoryRepo(): { repo: TransferCustodyRepo; state: InMemoryState } {
  const state: InMemoryState = {
    cash: new Map(),
    custody: new Map(),
    transfers: new Map(),
  };

  const repo: TransferCustodyRepo = {
    async findCashAccount(accountId) {
      return state.cash.get(accountId) ?? null;
    },
    async findCustodyAccount(custodyAccountId) {
      return state.custody.get(custodyAccountId) ?? null;
    },
    async findTransferByRequestId(requestId) {
      for (const record of state.transfers.values()) {
        if (record.requestId === requestId) {
          return record;
        }
      }
      return null;
    },
    async applyTransfer(input) {
      const from = state.cash.get(input.fromAccountId);
      const custody = state.custody.get(input.custodyAccountId);
      if (!from || !custody) {
        throw new Error('account vanished during transfer');
      }
      const amount = BigInt(input.amount);
      const fromAfter = BigInt(from.balance) - amount;
      const custodyAfter = BigInt(custody.balance) + amount;
      state.cash.set(from.accountId, { ...from, balance: fromAfter.toString() });
      state.custody.set(custody.custodyAccountId, {
        ...custody,
        balance: custodyAfter.toString(),
      });
      const record: TransferRecordRow = {
        transferId: input.transferId,
        requestId: input.requestId,
        fromAccountId: input.fromAccountId,
        custodyAccountId: input.custodyAccountId,
        amount: input.amount,
        currency: input.currency,
        status: 'COMPLETED',
        fromBalanceAfter: fromAfter.toString(),
        custodyBalanceAfter: custodyAfter.toString(),
        createdAt: input.createdAt,
      };
      state.transfers.set(record.transferId, record);
      return record;
    },
  };

  return { repo, state };
}

function seed(state: InMemoryState): void {
  state.cash.set('cash-1', {
    accountId: 'cash-1',
    currency: 'USD',
    balance: '1000',
    status: 'ACTIVE',
  });
  state.custody.set('cust-1', {
    custodyAccountId: 'cust-1',
    currency: 'USD',
    balance: '0',
    status: 'ACTIVE',
  });
}

function validRequest(overrides: Partial<TransferCustodyRequest> = {}): TransferCustodyRequest {
  return {
    requestId: 'req-1',
    fromAccountId: 'cash-1',
    custodyAccountId: 'cust-1',
    amount: '250',
    currency: 'USD',
    ...overrides,
  };
}

let idCounter = 0;
function fixedDeps() {
  const { repo, state } = createInMemoryRepo();
  seed(state);
  idCounter = 0;
  return {
    repo,
    state,
    newId: () => `tr-${++idCounter}`,
    now: () => '2024-01-01T00:00:00.000Z',
  };
}

describe('cashAccount.transferCustody', () => {
  it('正常路径：完成托管转移并更新余额', async () => {
    const deps = fixedDeps();
    const handler = createTransferCustodyHandler(deps);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    if (!result.ok) throw new Error('expected ok');
    const body = result.body as TransferRecordRow;
    expect(body.transferId).toBe('tr-1');
    expect(body.status).toBe('COMPLETED');
    expect(body.fromBalanceAfter).toBe('750');
    expect(body.custodyBalanceAfter).toBe('250');
    expect(deps.state.cash.get('cash-1')?.balance).toBe('750');
    expect(deps.state.custody.get('cust-1')?.balance).toBe('250');
  });

  it('参数非法：金额非正整数返回 400 INVALID_ARGUMENT', async () => {
    const deps = fixedDeps();
    const handler = createTransferCustodyHandler(deps);

    const result = await handler(validRequest({ amount: '-5' }));

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    if (result.ok) throw new Error('expected failure');
    const body = result.body as { code: string };
    expect(body.code).toBe(TransferCustodyErrorCode.INVALID_ARGUMENT);
  });

  it('参数非法：缺少 requestId 返回 400', async () => {
    const deps = fixedDeps();
    const handler = createTransferCustodyHandler(deps);

    const result = await handler({ fromAccountId: 'cash-1', custodyAccountId: 'cust-1', amount: '10', currency: 'USD' });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    if (result.ok) throw new Error('expected failure');
    const body = result.body as { code: string };
    expect(body.code).toBe(TransferCustodyErrorCode.INVALID_ARGUMENT);
  });

  it('重复提交：同一 requestId 幂等返回同一结果且不重复扣款', async () => {
    const deps = fixedDeps();
    const handler = createTransferCustodyHandler(deps);

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('expected ok');
    const firstBody = first.body as TransferRecordRow;
    const secondBody = second.body as TransferRecordRow;
    expect(secondBody.transferId).toBe(firstBody.transferId);
    expect(deps.state.cash.get('cash-1')?.balance).toBe('750');
    expect(deps.state.custody.get('cust-1')?.balance).toBe('250');
    expect(deps.state.transfers.size).toBe(1);
  });

  it('余额不足返回 409 INSUFFICIENT_FUNDS', async () => {
    const deps = fixedDeps();
    const handler = createTransferCustodyHandler(deps);

    const result = await handler(validRequest({ amount: '5000' }));

    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    if (result.ok) throw new Error('expected failure');
    const body = result.body as { code: string };
    expect(body.code).toBe(TransferCustodyErrorCode.INSUFFICIENT_FUNDS);
  });
});
