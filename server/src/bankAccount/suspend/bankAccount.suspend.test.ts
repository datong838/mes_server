import { describe, expect, it, beforeEach } from 'vitest';
import {
  createSuspendHandler,
  validateSuspendRequest,
  type BankAccountRecord,
  type BankAccountRepo,
  type BankAccountStatus,
  type IdempotencyRecord,
  type IdempotencyStore,
  type SuspendDeps,
} from './bankAccount.suspend.handler.js';

class InMemoryRepo implements BankAccountRepo {
  private readonly rows = new Map<string, BankAccountRecord>();

  seed(record: BankAccountRecord): void {
    this.rows.set(`${record.tenantId}:${record.id}`, record);
  }

  async findById(tenantId: string, accountId: string): Promise<BankAccountRecord | null> {
    return this.rows.get(`${tenantId}:${accountId}`) ?? null;
  }

  async updateStatus(
    tenantId: string,
    accountId: string,
    expectedVersion: number,
    patch: { status: BankAccountStatus; suspendedAt: string; suspendReason: string },
  ): Promise<BankAccountRecord | null> {
    const key = `${tenantId}:${accountId}`;
    const current = this.rows.get(key);
    if (current === undefined || current.version !== expectedVersion) {
      return null;
    }
    const next: BankAccountRecord = {
      ...current,
      status: patch.status,
      version: current.version + 1,
      suspendedAt: patch.suspendedAt,
      suspendReason: patch.suspendReason,
    };
    this.rows.set(key, next);
    return next;
  }
}

class InMemoryIdempotency implements IdempotencyStore {
  private readonly store = new Map<string, IdempotencyRecord>();

  async get(tenantId: string, key: string): Promise<IdempotencyRecord | null> {
    return this.store.get(`${tenantId}:${key}`) ?? null;
  }

  async put(record: IdempotencyRecord): Promise<void> {
    this.store.set(`${record.tenantId}:${record.key}`, record);
  }
}

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeDeps(): SuspendDeps {
  const repo = new InMemoryRepo();
  repo.seed({
    id: 'acc-1',
    tenantId: 'tenant-1',
    accountNo: '6222000000000001',
    status: 'ACTIVE',
    version: 3,
    suspendedAt: null,
    suspendReason: null,
  });
  return {
    repo,
    idempotency: new InMemoryIdempotency(),
    clock: { now: () => FIXED_NOW },
  };
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    accountId: 'acc-1',
    reason: 'risk review',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

describe('bankAccount.suspend handler', () => {
  let deps: SuspendDeps;

  beforeEach(() => {
    deps = makeDeps();
  });

  it('suspends an active account on the happy path', async () => {
    const handler = createSuspendHandler(deps);
    const result = await handler.handle(validBody());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.accountId).toBe('acc-1');
    expect(result.value.status).toBe('SUSPENDED');
    expect(result.value.version).toBe(4);
    expect(result.value.suspendedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = createSuspendHandler(deps);
    const missingReason = await handler.handle(validBody({ reason: '   ' }));
    expect(missingReason.ok).toBe(false);
    if (missingReason.ok) return;
    expect(missingReason.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler.handle(validBody({ expectedVersion: -1 }));
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) return;
    expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler.handle('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const handler = createSuspendHandler(deps);
    const first = await handler.handle(validBody());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler.handle(validBody());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(first.value.version);
    expect(second.value.suspendedAt).toBe(first.value.suspendedAt);
  });

  it('returns IDEMPOTENCY_CONFLICT when the key is reused with a different payload', async () => {
    const handler = createSuspendHandler(deps);
    const first = await handler.handle(validBody());
    expect(first.ok).toBe(true);

    const conflicting = await handler.handle(validBody({ reason: 'different reason' }));
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) return;
    expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns NOT_FOUND for unknown accounts and VERSION_CONFLICT for stale versions', async () => {
    const handler = createSuspendHandler(deps);
    const notFound = await handler.handle(validBody({ accountId: 'acc-missing' }));
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.error.code).toBe('NOT_FOUND');

    const stale = await handler.handle(validBody({ expectedVersion: 1 }));
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error.code).toBe('VERSION_CONFLICT');
  });

  it('validateSuspendRequest normalizes trims and accepts optional expectedVersion', () => {
    const parsed = validateSuspendRequest(validBody({ reason: '  risk review  ', expectedVersion: 3 }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.reason).toBe('risk review');
    expect(parsed.value.expectedVersion).toBe(3);
  });
});
