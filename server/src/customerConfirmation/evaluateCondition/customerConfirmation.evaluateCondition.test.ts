import { describe, expect, it } from 'vitest';
import {
  createEvaluateConditionHandler,
  createInMemoryEvaluateConditionRepo,
  evaluateCondition,
  isHandlerError,
  type EvaluateConditionResponse,
  type HandlerError,
} from './customerConfirmation.evaluateCondition.handler.js';

describe('customerConfirmation.evaluateCondition', () => {
  it('evaluates rules with matchMode all (normal path)', async () => {
    const repo = createInMemoryEvaluateConditionRepo();
    const handler = createEvaluateConditionHandler(repo, { newId: () => 'eval-1' });
    const result = await handler.handle({
      rules: [
        { field: 'status', operator: 'eq', value: 'ACTIVE' },
        { field: 'amount', operator: 'gte', value: 100 },
      ],
      context: { status: 'ACTIVE', amount: 250 },
      matchMode: 'all',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.evaluationId).toBe('eval-1');
      expect(result.data.matched).toBe(true);
      expect(result.data.results).toHaveLength(2);
      expect(result.data.results.every((r) => r.matched)).toBe(true);
    }
  });

  it('rejects invalid input with error codes', async () => {
    const handler = createEvaluateConditionHandler(createInMemoryEvaluateConditionRepo());

    const notObject = await handler.handle(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const emptyRules = await handler.handle({ rules: [], context: {} });
    expect(emptyRules.ok).toBe(false);
    if (!emptyRules.ok) {
      expect(emptyRules.error.code).toBe('MISSING_FIELD');
    }

    const badOperator = await handler.handle({
      rules: [{ field: 'x', operator: 'regex', value: 'a' }],
      context: { x: 'a' },
    });
    expect(badOperator.ok).toBe(false);
    if (!badOperator.ok) {
      expect(badOperator.error.code).toBe('UNSUPPORTED_OPERATOR');
    }

    const badMatchMode = await handler.handle({
      rules: [{ field: 'x', operator: 'eq', value: 1 }],
      context: { x: 1 },
      matchMode: 'some',
    });
    expect(badMatchMode.ok).toBe(false);
    if (!badMatchMode.ok) {
      expect(badMatchMode.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for duplicate requestId', async () => {
    const repo = createInMemoryEvaluateConditionRepo();
    const handler = createEvaluateConditionHandler(repo, { newId: () => 'generated' });
    const payload = {
      rules: [{ field: 'status', operator: 'eq', value: 'ACTIVE' }],
      context: { status: 'ACTIVE' },
      requestId: 'req-42',
    };

    const first = await handler.handle(payload);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.data.evaluationId).toBe('req-42');
    }

    const second = await handler.handle(payload);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('DUPLICATE_REQUEST');
    }
  });

  it('supports any matchMode and helper function', async () => {
    const repo = createInMemoryEvaluateConditionRepo();
    const result = await evaluateCondition(
      {
        rules: [
          { field: 'status', operator: 'eq', value: 'ACTIVE' },
          { field: 'amount', operator: 'gt', value: 1000 },
        ],
        context: { status: 'ACTIVE', amount: 5 },
        matchMode: 'any',
      },
      repo,
      { newId: () => 'eval-any' },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const data: EvaluateConditionResponse = result.data;
      expect(data.matched).toBe(true);
      expect(data.matchMode).toBe('any');
    }
  });

  it('narrows handler errors with generic type guard', () => {
    const err: HandlerError = { code: 'INVALID_ARGUMENT', message: 'bad' };
    const value: EvaluateConditionResponse | HandlerError = err;
    expect(isHandlerError(value)).toBe(true);
    expect(isHandlerError({ code: 'X' })).toBe(false);
  });
});
