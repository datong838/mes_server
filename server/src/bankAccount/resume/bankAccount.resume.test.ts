import { describe, expect, it } from 'vitest';
import {
  createInMemoryBankAccountRepo,
  isHandlerError,
  resumeBankAccount,
  type BankAccountRecord,
  type ResumeDeps,
} from './bankAccount.resume.handler.js';

const FIXED_NOW = new Date('2024-05-01T00:00:00.000Z');

function makeSeed(): BankAccountRecord[] {
  return [
    {
      id: 'acc-1',
      tenantId: 'tenant-1',
      accountNo: '6222000000000001',
      status: 'frozen',
      updatedAt: '2024-01-01T00:00:00.000Z',
    },
    {
      id: 'acc-2',
      tenantId: 'tenant-1',
      accountNo: '6222000000000002',
      status: 'closed',
      updatedAt: '2024-01-02T00:00:00.000Z',
    },
  ];
}

function makeDeps(seed: BankAccountRecord[] = makeSeed()): ResumeDeps {
  return {
    repo: createInMemoryBankAccountRepo(seed),
    now: () => FIXED_NOW,
  };
}

describe('bankAccount.resume', () => {
  it('resumes a frozen account (normal path)', async () => {
    const deps = makeDeps();
    const result = await resumeBankAccount(
      { tenantId: 'tenant-1', accountId: 'acc-1', reason: 'customer request' },
      deps,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.accountId).toBe('acc-1');
      expect(result.data.status).toBe('active');
      expect(result.data.resumedAt).toBe(FIXED_NOW.toISOString());
    }
    const stored = await deps.repo.findById('tenant-1', 'acc-1');
    expect(stored?.status).toBe('active');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const missing = await resumeBankAccount({ tenantId: 'tenant-1' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(isHandlerError(missing.error)).toBe(true);
    }

    const notObject = await resumeBankAccount('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const badReason = await resumeBankAccount(
      { tenantId: 'tenant-1', accountId: 'acc-1', reason: 42 },
      deps,
    );
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) expect(badReason.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated resume submissions', async () => {
    const deps = makeDeps();
    const first = await resumeBankAccount({ tenantId: 'tenant-1', accountId: 'acc-1' }, deps);
    expect(first.ok).toBe(true);
    const second = await resumeBankAccount({ tenantId: 'tenant-1', accountId: 'acc-1' }, deps);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.accountId).toBe(first.data.accountId);
      expect(second.data.status).toBe('active');
      expect(second.data.resumedAt).toBe(first.data.resumedAt);
    }
  });

  it('returns NOT_FOUND for unknown account and CONFLICT for closed account', async () => {
    const deps = makeDeps();
    const missing = await resumeBankAccount({ tenantId: 'tenant-1', accountId: 'acc-x' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');

    const closed = await resumeBankAccount({ tenantId: 'tenant-1', accountId: 'acc-2' }, deps);
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.error.code).toBe('CONFLICT');
  });
});
