import { describe, expect, it } from 'vitest';
import {
  cancelRetirement,
  createInMemoryDeps,
  newIdempotencyKey,
  type FormulaRecord,
} from './formula.cancelRetirement.handler.js';

function retiredFormula(overrides: Partial<FormulaRecord> = {}): FormulaRecord {
  return {
    formulaId: 'formula-001',
    tenantId: 'tenant-a',
    status: 'RETIRED',
    retiredAt: '2024-01-01T00:00:00.000Z',
    retirementReason: 'obsolete',
    updatedAt: '2024-01-01T00:00:00.000Z',
    version: 3,
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-a',
    formulaId: 'formula-001',
    operatorId: 'user-42',
    reason: 'restore for reuse',
    idempotencyKey: newIdempotencyKey(),
    ...overrides,
  };
}

describe('formula.cancelRetirement', () => {
  it('cancels retirement on a RETIRED formula (happy path)', async () => {
    const deps = createInMemoryDeps([retiredFormula()]);
    const result = await cancelRetirement(deps, validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('ACTIVE');
    expect(result.value.retiredAt).toBeNull();
    expect(result.value.retirementReason).toBeNull();
    expect(result.value.version).toBe(4);
    expect(result.value.idempotentReplay).toBe(false);
    const stored = deps.store.formulas.get('tenant-a::formula-001');
    expect(stored?.status).toBe('ACTIVE');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = createInMemoryDeps([retiredFormula()]);
    const missing = await cancelRetirement(deps, { tenantId: 'tenant-a' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badKey = await cancelRetirement(deps, validRequest({ idempotencyKey: 'short' }));
    expect(badKey.ok).toBe(false);
    if (badKey.ok) return;
    expect(badKey.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await cancelRetirement(deps, null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('returns NOT_FOUND for unknown formula and CONFLICT_STATE for non-retired', async () => {
    const deps = createInMemoryDeps([retiredFormula({ formulaId: 'formula-active', status: 'ACTIVE' })]);
    const notFound = await cancelRetirement(deps, validRequest({ formulaId: 'missing' }));
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.error.code).toBe('NOT_FOUND');

    const conflict = await cancelRetirement(deps, validRequest({ formulaId: 'formula-active' }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('CONFLICT_STATE');
  });

  it('is idempotent on duplicate submission with same key', async () => {
    const deps = createInMemoryDeps([retiredFormula()]);
    const req = validRequest();
    const first = await cancelRetirement(deps, req);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await cancelRetirement(deps, req);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(first.value.version);
    expect(second.value.updatedAt).toBe(first.value.updatedAt);
    const stored = deps.store.formulas.get('tenant-a::formula-001');
    expect(stored?.version).toBe(first.value.version);
  });

  it('rejects idempotency key reused for a different formula', async () => {
    const deps = createInMemoryDeps([
      retiredFormula(),
      retiredFormula({ formulaId: 'formula-002' }),
    ]);
    const key = newIdempotencyKey();
    const first = await cancelRetirement(deps, validRequest({ idempotencyKey: key }));
    expect(first.ok).toBe(true);
    const second = await cancelRetirement(
      deps,
      validRequest({ idempotencyKey: key, formulaId: 'formula-002' }),
    );
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
