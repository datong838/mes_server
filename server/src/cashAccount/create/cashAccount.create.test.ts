import { describe, expect, it } from 'vitest';
import {
  createCashAccount,
  createInMemoryRepo,
  validateCreateRequest,
  type CashAccountCreateRequest,
  type HandlerDeps,
} from './cashAccount.create.handler.js';

function makeDeps(): HandlerDeps {
  let seq = 0;
  return {
    repo: createInMemoryRepo(),
    idGenerator: { next: () => `id-${++seq}` },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
  };
}

function validRequest(overrides: Partial<CashAccountCreateRequest> = {}): CashAccountCreateRequest {
  return {
    tenantId: 'tenant-1',
    accountCode: 'CASH-001',
    accountName: 'Main Cash',
    currency: 'CNY',
    accountType: 'CASH',
    openingBalance: 100,
    ...overrides,
  };
}

describe('cashAccount.create handler', () => {
  it('creates a cash account on the happy path', async () => {
    const deps = makeDeps();
    const result = await createCashAccount(validRequest(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.code).toBe('OK');
    expect(result.value.data.id).toBe('id-1');
    expect(result.value.data.accountCode).toBe('CASH-001');
    expect(result.value.data.status).toBe('ACTIVE');
    expect(result.value.data.openingBalance).toBe(100);
    expect(result.value.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const badCurrency = await createCashAccount(validRequest({ currency: 'cny' }), deps);
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) {
      expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');
      expect(badCurrency.error.details?.field).toBe('currency');
    }

    const missingName = await createCashAccount(
      { ...validRequest(), accountName: '' } as unknown,
      deps,
    );
    expect(missingName.ok).toBe(false);

    const notObject = await createCashAccount('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const bankWithoutNo = await createCashAccount(
      validRequest({ accountType: 'BANK', bankAccountNo: undefined }),
      deps,
    );
    expect(bankWithoutNo.ok).toBe(false);
  });

  it('is idempotent against duplicate submissions', async () => {
    const deps = makeDeps();
    const first = await createCashAccount(validRequest(), deps);
    expect(first.ok).toBe(true);

    const second = await createCashAccount(validRequest(), deps);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('DUPLICATE_ACCOUNT_CODE');
      expect(second.error.details?.accountCode).toBe('CASH-001');
    }

    const third = await createCashAccount(validRequest({ accountName: 'Renamed' }), deps);
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.error.code).toBe('DUPLICATE_ACCOUNT_CODE');
    }
  });

  it('validateCreateRequest normalizes optional fields', () => {
    const result = validateCreateRequest({
      tenantId: ' t1 ',
      accountCode: 'B-01',
      accountName: ' Bank ',
      currency: 'USD',
      accountType: 'BANK',
      bankAccountNo: ' 6222 ',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.tenantId).toBe('t1');
      expect(result.value.accountName).toBe('Bank');
      expect(result.value.bankAccountNo).toBe('6222');
      expect(result.value.openingBalance).toBe(0);
    }
  });
});
