import { describe, expect, it, beforeEach } from 'vitest';
import {
  closeBankAccount,
  type BankAccountRecord,
  type BankAccountRepo,
  type CloseBankAccountResponse,
  type HandlerDeps,
} from './bankAccount.close.handler.js';

interface IdemEntry {
  requestHash: string;
  response: CloseBankAccountResponse;
}

class InMemoryRepo implements BankAccountRepo {
  accounts = new Map<string, BankAccountRecord>();
  idem = new Map<string, IdemEntry>();

  private key(tenantId: string, accountId: string): string {
    return `${tenantId}::${accountId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  seed(account: BankAccountRecord): void {
    this.accounts.set(this.key(account.tenantId, account.accountId), account);
  }

  async findById(tenantId: string, accountId: string): Promise<BankAccountRecord | null> {
    return this.accounts.get(this.key(tenantId, accountId)) ?? null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<IdemEntry | null> {
    return this.idem.get(this.idemKey(tenantId, idempotencyKey)) ?? null;
  }

  async saveIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
    requestHash: string,
    response: CloseBankAccountResponse,
  ): Promise<void> {
    this.idem.set(this.idemKey(tenantId, idempotencyKey), { requestHash, response });
  }

  async closeAccount(
    tenantId: string,
    accountId: string,
    expectedVersion: number,
    reason: string,
    closedAt: string,
  ): Promise<BankAccountRecord | null> {
    const k = this.key(tenantId, accountId);
    const current = this.accounts.get(k);
    if (!current || current.version !== expectedVersion) {
      return null;
    }
    const updated: BankAccountRecord = {
      ...current,
      status: 'CLOSED',
      closedAt,
      closeReason: reason,
      version: current.version + 1,
    };
    this.accounts.set(k, updated);
    return updated;
  }
}

const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');

function makeDeps(repo: BankAccountRepo): HandlerDeps {
  return {
    repo,
    clock: { now: () => FIXED_NOW },
    idGenerator: { next: () => 'fixed-id' },
  };
}

function activeAccount(overrides: Partial<BankAccountRecord> = {}): BankAccountRecord {
  return {
    accountId: 'acc-1',
    tenantId: 'tenant-1',
    accountNo: '6222020000000001',
    status: 'ACTIVE',
    balanceCents: 0,
    currency: 'CNY',
    closedAt: null,
    closeReason: null,
    version: 1,
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    accountId: 'acc-1',
    reason: 'customer request',
    idempotencyKey: 'idem-1',
    operatorId: 'op-1',
    ...overrides,
  };
}

describe('bankAccount.close handler', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
    repo.seed(activeAccount());
  });

  it('closes an active zero-balance account (normal path)', async () => {
    const result = await closeBankAccount(validRequest(), makeDeps(repo));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.accountId).toBe('acc-1');
    expect(result.data.status).toBe('CLOSED');
    expect(result.data.closedAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.closeReason).toBe('customer request');
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant-1', 'acc-1');
    expect(stored?.status).toBe('CLOSED');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments (missing fields / bad reason)', async () => {
    const missing = await closeBankAccount(
      { tenantId: 'tenant-1', accountId: 'acc-1' },
      makeDeps(repo),
    );
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');
    expect(missing.error.details?.fields).toEqual(
      expect.arrayContaining(['reason', 'idempotencyKey', 'operatorId']),
    );

    const shortReason = await closeBankAccount(
      validRequest({ reason: 'x' }),
      makeDeps(repo),
    );
    expect(shortReason.ok).toBe(false);
    if (shortReason.ok) return;
    expect(shortReason.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await closeBankAccount('nope', makeDeps(repo));
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission with same key', async () => {
    const deps = makeDeps(repo);
    const first = await closeBankAccount(validRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await closeBankAccount(validRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.closedAt).toBe(first.data.closedAt);
    expect(second.data.status).toBe('CLOSED');

    const stored = await repo.findById('tenant-1', 'acc-1');
    expect(stored?.version).toBe(2);
  });

  it('rejects idempotency key reuse with different payload', async () => {
    const deps = makeDeps(repo);
    const first = await closeBankAccount(validRequest(), deps);
    expect(first.ok).toBe(true);

    const conflict = await closeBankAccount(
      validRequest({ reason: 'different reason' }),
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('rejects closing an account with non-zero balance', async () => {
    repo.seed(activeAccount({ balanceCents: 500 }));
    const result = await closeBankAccount(validRequest(), makeDeps(repo));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ACCOUNT_NOT_CLOSABLE');
  });

  it('rejects unknown account', async () => {
    const result = await closeBankAccount(
      validRequest({ accountId: 'missing' }),
      makeDeps(repo),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ACCOUNT_NOT_FOUND');
  });
});
