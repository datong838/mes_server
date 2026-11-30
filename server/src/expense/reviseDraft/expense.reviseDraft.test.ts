import { describe, it, expect } from 'vitest';
import {
  reviseDraft,
  createInMemoryDeps,
  type Clock,
  type ExpenseDraftRecord,
  type ReviseDraftRequest,
  type ReviseDraftResponse,
  type ErrorResult,
} from './expense.reviseDraft.handler.js';

const fixedClock: Clock = {
  now: () => new Date('2024-05-01T10:00:00.000Z'),
};

function seedRecord(overrides: Partial<ExpenseDraftRecord> = {}): ExpenseDraftRecord {
  return {
    id: 'exp-1',
    tenantId: 'tenant-1',
    employeeId: 'emp-1',
    status: 'draft',
    version: 1,
    amountCents: 1000,
    currency: 'USD',
    category: 'travel',
    description: 'initial',
    occurredAt: '2024-04-01',
    updatedAt: '2024-04-01T00:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    tenantId: 'tenant-1',
    employeeId: 'emp-1',
    expenseId: 'exp-1',
    expectedVersion: 1,
    idempotencyKey: 'idem-1',
    patch: { amountCents: 2500, description: 'updated' },
    ...overrides,
  };
}

function isError(r: ReviseDraftResponse | ErrorResult): r is ErrorResult {
  return r.ok === false;
}

describe('expense.reviseDraft', () => {
  it('revises a draft expense on the happy path', async () => {
    const deps = createInMemoryDeps([seedRecord()], fixedClock);
    const result = await reviseDraft(baseRequest(), deps);

    expect(isError(result)).toBe(false);
    if (isError(result)) return;
    expect(result.ok).toBe(true);
    expect(result.idempotentReplay).toBe(false);
    expect(result.expense.amountCents).toBe(2500);
    expect(result.expense.description).toBe('updated');
    expect(result.expense.version).toBe(2);
    expect(result.expense.updatedAt).toBe('2024-05-01T10:00:00.000Z');

    const stored = await deps.expenseRepo.findById('tenant-1', 'exp-1');
    expect(stored?.amountCents).toBe(2500);
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const deps = createInMemoryDeps([seedRecord()], fixedClock);

    const missing = await reviseDraft({ tenantId: 'tenant-1' }, deps);
    expect(isError(missing)).toBe(true);
    if (isError(missing)) expect(missing.code).toBe('INVALID_INPUT');

    const badPatch = await reviseDraft(baseRequest({ patch: { amountCents: -5 } }), deps);
    expect(isError(badPatch)).toBe(true);
    if (isError(badPatch)) expect(badPatch.code).toBe('INVALID_INPUT');

    const emptyPatch = await reviseDraft(baseRequest({ patch: {} }), deps);
    expect(isError(emptyPatch)).toBe(true);
    if (isError(emptyPatch)) expect(emptyPatch.code).toBe('INVALID_INPUT');

    const badVersion = await reviseDraft(baseRequest({ expectedVersion: 0 }), deps);
    expect(isError(badVersion)).toBe(true);
    if (isError(badVersion)) expect(badVersion.code).toBe('INVALID_INPUT');
  });

  it('replays idempotently for the same key and payload', async () => {
    const deps = createInMemoryDeps([seedRecord()], fixedClock);
    const req = baseRequest();

    const first = await reviseDraft(req, deps);
    expect(isError(first)).toBe(false);
    if (isError(first)) return;
    expect(first.idempotentReplay).toBe(false);

    const second = await reviseDraft(req, deps);
    expect(isError(second)).toBe(false);
    if (isError(second)) return;
    expect(second.idempotentReplay).toBe(true);
    expect(second.expense.version).toBe(first.expense.version);

    const stored = await deps.expenseRepo.findById('tenant-1', 'exp-1');
    expect(stored?.version).toBe(2);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = createInMemoryDeps([seedRecord()], fixedClock);
    const first = await reviseDraft(baseRequest(), deps);
    expect(isError(first)).toBe(false);

    const conflict = await reviseDraft(baseRequest({ patch: { amountCents: 9999 } }), deps);
    expect(isError(conflict)).toBe(true);
    if (isError(conflict)) expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports version conflict, not found, forbidden and invalid status', async () => {
    const deps = createInMemoryDeps(
      [
        seedRecord(),
        seedRecord({ id: 'exp-2', employeeId: 'emp-2' }),
        seedRecord({ id: 'exp-3', status: 'submitted' }),
      ],
      fixedClock,
    );

    const versionConflict = await reviseDraft(baseRequest({ expectedVersion: 7 }), deps);
    expect(isError(versionConflict)).toBe(true);
    if (isError(versionConflict)) expect(versionConflict.code).toBe('VERSION_CONFLICT');

    const notFound = await reviseDraft(baseRequest({ expenseId: 'missing' }), deps);
    expect(isError(notFound)).toBe(true);
    if (isError(notFound)) expect(notFound.code).toBe('NOT_FOUND');

    const forbidden = await reviseDraft(baseRequest({ expenseId: 'exp-2' }), deps);
    expect(isError(forbidden)).toBe(true);
    if (isError(forbidden)) expect(forbidden.code).toBe('FORBIDDEN');

    const invalidStatus = await reviseDraft(baseRequest({ expenseId: 'exp-3' }), deps);
    expect(isError(invalidStatus)).toBe(true);
    if (isError(invalidStatus)) expect(invalidStatus.code).toBe('INVALID_STATUS');
  });
});
