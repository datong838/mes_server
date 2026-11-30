import { describe, expect, it } from 'vitest';
import {
  applyScheduledRetirement,
  type FormulaRecord,
  type FormulaRepo,
  type RetirementApplicationRecord,
} from './formula.applyScheduledRetirement.handler.js';

class InMemoryFormulaRepo implements FormulaRepo {
  formulas = new Map<string, FormulaRecord>();
  applications = new Map<string, RetirementApplicationRecord>();
  insertCalls = 0;

  async findFormula(formulaId: string): Promise<FormulaRecord | null> {
    return this.formulas.get(formulaId) ?? null;
  }

  async findApplicationByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<RetirementApplicationRecord | null> {
    for (const app of this.applications.values()) {
      if (app.idempotencyKey === idempotencyKey) {
        return app;
      }
    }
    return null;
  }

  async insertApplication(
    record: RetirementApplicationRecord,
  ): Promise<RetirementApplicationRecord> {
    this.insertCalls += 1;
    this.applications.set(record.applicationId, record);
    return record;
  }

  async markFormulaScheduledRetirement(formulaId: string): Promise<void> {
    const formula = this.formulas.get(formulaId);
    if (formula) {
      this.formulas.set(formulaId, {
        ...formula,
        status: 'SCHEDULED_RETIREMENT',
      });
    }
  }
}

function makeDeps() {
  const repo = new InMemoryFormulaRepo();
  repo.formulas.set('formula-1', { formulaId: 'formula-1', status: 'ACTIVE' });
  let counter = 0;
  return {
    repo,
    clock: { now: () => new Date('2024-06-01T00:00:00.000Z') },
    idGenerator: { next: () => `app-${++counter}` },
  };
}

const validRequest = {
  formulaId: 'formula-1',
  effectiveDate: '2024-12-31',
  retirementReason: 'superseded by v2',
  requestedBy: 'user-42',
  idempotencyKey: 'idem-1',
};

describe('formula.applyScheduledRetirement', () => {
  it('schedules retirement on the happy path', async () => {
    const deps = makeDeps();
    const result = await applyScheduledRetirement(validRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      applicationId: 'app-1',
      formulaId: 'formula-1',
      status: 'SCHEDULED',
      effectiveDate: '2024-12-31',
      retirementReason: 'superseded by v2',
      requestedBy: 'user-42',
      createdAt: '2024-06-01T00:00:00.000Z',
    });
    expect(deps.repo.insertCalls).toBe(1);
    expect(deps.repo.formulas.get('formula-1')?.status).toBe(
      'SCHEDULED_RETIREMENT',
    );
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();

    const missingFormula = await applyScheduledRetirement(
      { ...validRequest, formulaId: '' },
      deps,
    );
    expect(missingFormula.ok).toBe(false);
    if (!missingFormula.ok) {
      expect(missingFormula.code).toBe('INVALID_ARGUMENT');
    }

    const badDate = await applyScheduledRetirement(
      { ...validRequest, effectiveDate: '2024-13-40' },
      deps,
    );
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await applyScheduledRetirement(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }

    expect(deps.repo.insertCalls).toBe(0);
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = makeDeps();
    const first = await applyScheduledRetirement(validRequest, deps);
    const second = await applyScheduledRetirement(validRequest, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.applicationId).toBe(first.value.applicationId);
    expect(deps.repo.insertCalls).toBe(1);
  });

  it('rejects unknown formula and already retired formula', async () => {
    const deps = makeDeps();

    const notFound = await applyScheduledRetirement(
      { ...validRequest, formulaId: 'missing' },
      deps,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.code).toBe('FORMULA_NOT_FOUND');
    }

    deps.repo.formulas.set('formula-2', {
      formulaId: 'formula-2',
      status: 'RETIRED',
    });
    const retired = await applyScheduledRetirement(
      { ...validRequest, formulaId: 'formula-2', idempotencyKey: 'idem-2' },
      deps,
    );
    expect(retired.ok).toBe(false);
    if (!retired.ok) {
      expect(retired.code).toBe('FORMULA_ALREADY_RETIRED');
    }
  });
});
