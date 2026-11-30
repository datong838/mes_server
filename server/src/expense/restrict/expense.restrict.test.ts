import { describe, expect, it } from 'vitest';
import {
  createExpenseRestrictHandler,
  createInMemoryExpenseRestrictRepo,
  isExpenseRestrictError,
  restrictExpense,
  type ExpenseRestrictDeps,
  type ExpenseRestrictRequest,
} from './expense.restrict.handler.js';

function makeDeps(): ExpenseRestrictDeps {
  let seq = 0;
  return {
    repo: createInMemoryExpenseRestrictRepo(),
    newId: () => `id-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function baseRequest(overrides: Partial<ExpenseRestrictRequest> = {}): ExpenseRestrictRequest {
  return {
    tenantId: 'tenant-1',
    scope: 'category',
    scopeId: 'cat-travel',
    kind: 'cap',
    capAmountCents: 50000,
    reason: 'travel budget',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('expense.restrict handler', () => {
  it('creates a restriction on the happy path', async () => {
    const deps = makeDeps();
    const handler = createExpenseRestrictHandler(deps);
    const result = await handler(baseRequest());

    expect(isExpenseRestrictError(result)).toBe(false);
    if (isExpenseRestrictError(result)) return;
    expect(result.ok).toBe(true);
    expect(result.idempotentReplay).toBe(false);
    expect(result.restrict.id).toBe('id-1');
    expect(result.restrict.tenantId).toBe('tenant-1');
    expect(result.restrict.scope).toBe('category');
    expect(result.restrict.kind).toBe('cap');
    expect(result.restrict.capAmountCents).toBe(50000);
    expect(result.restrict.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();

    const missingTenant = await restrictExpense(baseRequest({ tenantId: '   ' }), deps);
    expect(isExpenseRestrictError(missingTenant)).toBe(true);
    if (isExpenseRestrictError(missingTenant)) {
      expect(missingTenant.code).toBe('MISSING_FIELD');
    }

    const badScope = await restrictExpense(
      baseRequest({ scope: 'unknown' as unknown as ExpenseRestrictRequest['scope'] }),
      deps,
    );
    expect(isExpenseRestrictError(badScope)).toBe(true);
    if (isExpenseRestrictError(badScope)) {
      expect(badScope.code).toBe('INVALID_SCOPE');
    }

    const badCap = await restrictExpense(baseRequest({ capAmountCents: -1 }), deps);
    expect(isExpenseRestrictError(badCap)).toBe(true);
    if (isExpenseRestrictError(badCap)) {
      expect(badCap.code).toBe('INVALID_CAP_AMOUNT');
    }

    const missingCap = await restrictExpense(baseRequest({ capAmountCents: undefined }), deps);
    expect(isExpenseRestrictError(missingCap)).toBe(true);
    if (isExpenseRestrictError(missingCap)) {
      expect(missingCap.code).toBe('INVALID_CAP_AMOUNT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const handler = createExpenseRestrictHandler(deps);

    const first = await handler(baseRequest({ idempotencyKey: 'idem-dup' }));
    const second = await handler(baseRequest({ idempotencyKey: 'idem-dup', reason: 'changed reason' }));

    expect(isExpenseRestrictError(first)).toBe(false);
    expect(isExpenseRestrictError(second)).toBe(false);
    if (isExpenseRestrictError(first) || isExpenseRestrictError(second)) return;

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.restrict.id).toBe(first.restrict.id);
    expect(second.restrict.reason).toBe('travel budget');
  });
});
