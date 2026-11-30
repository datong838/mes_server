import { describe, expect, it } from 'vitest';
import {
  simulateDraft,
  type FormulaRecord,
  type FormulaSimulateDraftResponse,
  type HandlerDeps,
} from './formula.simulateDraft.handler.js';

function createDeps(overrides?: Partial<HandlerDeps>): HandlerDeps {
  const formulas: FormulaRecord[] = [
    {
      id: 'formula-1',
      name: 'total price',
      expression: 'price * quantity',
      variables: ['price', 'quantity'],
    },
  ];
  const store = new Map<string, FormulaSimulateDraftResponse>();
  const deps: HandlerDeps = {
    formulaRepo: {
      findById: async (id: string) => formulas.find((f) => f.id === id) ?? null,
    },
    simulationRepo: {
      findByRequestId: async (requestId: string) => store.get(requestId) ?? null,
      save: async (requestId: string, response: FormulaSimulateDraftResponse) => {
        store.set(requestId, response);
      },
    },
    newId: () => 'sim-fixed-id',
  };
  return { ...deps, ...overrides };
}

describe('formula.simulateDraft', () => {
  it('evaluates a draft expression with provided variables', async () => {
    const result = await simulateDraft(
      {
        formulaId: 'formula-1',
        draftExpression: 'price * quantity + 5',
        variables: { price: 10, quantity: 3 },
      },
      createDeps(),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.result).toBe(35);
      expect(result.value.formulaId).toBe('formula-1');
      expect(result.value.simulationId).toBe('sim-fixed-id');
      expect(result.value.evaluatedVariables).toEqual({ price: 10, quantity: 3 });
      expect(result.value.warnings).toEqual([]);
    }
  });

  it('rejects invalid arguments', async () => {
    const missingFormula = await simulateDraft({ draftExpression: '1 + 1' }, createDeps());
    expect(missingFormula.ok).toBe(false);
    if (!missingFormula.ok) {
      expect(missingFormula.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVariables = await simulateDraft(
      { formulaId: 'formula-1', draftExpression: 'price', variables: { price: 'x' } },
      createDeps(),
    );
    expect(badVariables.ok).toBe(false);
    if (!badVariables.ok) {
      expect(badVariables.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await simulateDraft(null, createDeps());
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated requestId submissions', async () => {
    const deps = createDeps();
    const payload = {
      formulaId: 'formula-1',
      draftExpression: 'price * quantity',
      variables: { price: 2, quantity: 4 },
      requestId: 'req-1',
    };
    const first = await simulateDraft(payload, deps);
    const second = await simulateDraft(payload, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.simulationId).toBe(first.value.simulationId);
      expect(second.value.result).toBe(first.value.result);
    }
  });

  it('reports unknown formula and unknown variables', async () => {
    const notFound = await simulateDraft(
      { formulaId: 'missing', draftExpression: '1 + 1' },
      createDeps(),
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('FORMULA_NOT_FOUND');
    }

    const unknownVar = await simulateDraft(
      { formulaId: 'formula-1', draftExpression: 'price * unknownVar', variables: { price: 1 } },
      createDeps(),
    );
    expect(unknownVar.ok).toBe(false);
    if (!unknownVar.ok) {
      expect(unknownVar.error.code).toBe('UNKNOWN_VARIABLE');
    }
  });
});
