import { describe, expect, it } from 'vitest';

import {
  activateVerifiedHandler,
  createInMemoryDeps,
  type BankAccountRecord,
  type Deps,
} from './bankAccount.activateVerified.handler.js';

const TENANT = 'tenant-001';
const ACCOUNT = 'acct-001';
const OPERATOR = 'op-001';
const KEY = 'idem-key-0001';

function seedAccount(overrides: Partial<BankAccountRecord> = {}): BankAccountRecord {
  return {
    id: ACCOUNT,
    tenantId: TENANT,
    accountNo: '6222020000000001',
    status: 'pending',
    verifiedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function fixedDeps(account: BankAccountRecord = seedAccount()): Deps {
  const base = createInMemoryDeps({ accounts: [account] });
  return {
    ...base,
    clock: { now: () => new Date('2024-06-01T12:00:00.000Z') },
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: TENANT,
    bankAccountId: ACCOUNT,
    idempotencyKey: KEY,
    operatorId: OPERATOR,
    ...overrides,
  };
}

describe('bankAccount.activateVerified handler', () => {
  it('activates a pending bank account (happy path)', async () => {
    const deps = fixedDeps();
    const result = await activateVerifiedHandler(deps, validRequest());

    expect(result.status).toBe(200);
    if ('code' in result.body) {
      throw new Error(`unexpected error: ${result.body.code}`);
    }
    expect(result.body.bankAccountId).toBe(ACCOUNT);
    expect(result.body.status).toBe('verified');
    expect(result.body.verifiedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(result.body.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments with 400 INVALID_ARGUMENT', async () => {
    const deps = fixedDeps();

    const missing = await activateVerifiedHandler(deps, { tenantId: TENANT });
    expect(missing.status).toBe(400);
    expect('code' in missing.body && missing.body.code).toBe('INVALID_ARGUMENT');

    const badKey = await activateVerifiedHandler(deps, validRequest({ idempotencyKey: 'short' }));
    expect(badKey.status).toBe(400);
    expect('code' in badKey.body && badKey.body.code).toBe('INVALID_ARGUMENT');

    const notObject = await activateVerifiedHandler(deps, null);
    expect(notObject.status).toBe(400);
    expect('code' in notObject.body && notObject.body.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = fixedDeps();

    const first = await activateVerifiedHandler(deps, validRequest());
    expect(first.status).toBe(200);
    if ('code' in first.body) {
      throw new Error(`unexpected error: ${first.body.code}`);
    }
    expect(first.body.idempotentReplay).toBe(false);

    const second = await activateVerifiedHandler(deps, validRequest());
    expect(second.status).toBe(200);
    if ('code' in second.body) {
      throw new Error(`unexpected error: ${second.body.code}`);
    }
    expect(second.body.idempotentReplay).toBe(true);
    expect(second.body.verifiedAt).toBe(first.body.verifiedAt);
    expect(second.body.bankAccountId).toBe(first.body.bankAccountId);
  });

  it('returns 404 for unknown bank account', async () => {
    const deps = fixedDeps();
    const result = await activateVerifiedHandler(
      deps,
      validRequest({ bankAccountId: 'acct-missing' }),
    );
    expect(result.status).toBe(404);
    expect('code' in result.body && result.body.code).toBe('NOT_FOUND');
  });

  it('returns 409 for rejected bank account', async () => {
    const deps = fixedDeps(seedAccount({ status: 'rejected' }));
    const result = await activateVerifiedHandler(deps, validRequest());
    expect(result.status).toBe(409);
    expect('code' in result.body && result.body.code).toBe('CONFLICT_STATE');
  });
});
