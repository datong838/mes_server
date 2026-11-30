import { describe, expect, it } from 'vitest';
import {
  createInMemoryIdempotencyStore,
  createInMemoryRepo,
  reverseMatchHandler,
  validateReverseMatchRequest,
  type FundPlanItemRow,
  type ReverseMatchDeps,
} from './fundPlan.reverseMatch.handler.js';

const rows: readonly FundPlanItemRow[] = [
  { planItemId: 'pi-1', fundPlanId: 'fp-1', tenantId: 't-1', amount: 40, currency: 'CNY', status: 'ACTIVE' },
  { planItemId: 'pi-2', fundPlanId: 'fp-1', tenantId: 't-1', amount: 70, currency: 'CNY', status: 'ACTIVE' },
  { planItemId: 'pi-3', fundPlanId: 'fp-1', tenantId: 't-1', amount: 100, currency: 'USD', status: 'ACTIVE' },
  { planItemId: 'pi-4', fundPlanId: 'fp-1', tenantId: 't-1', amount: 100, currency: 'CNY', status: 'CLOSED' },
];

function makeDeps(): ReverseMatchDeps {
  return { repo: createInMemoryRepo(rows), idempotency: createInMemoryIdempotencyStore() };
}

describe('fundPlan.reverseMatch', () => {
  it('matches candidates on the happy path', async () => {
    const deps = makeDeps();
    const result = await reverseMatchHandler(
      { tenantId: 't-1', fundPlanId: 'fp-1', targetAmount: 100, currency: 'CNY', requestId: 'req-1' },
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.requestId).toBe('req-1');
    expect(result.value.matched).toBe(true);
    expect(result.value.totalMatched).toBe(100);
    expect(result.value.candidates.map((c) => c.planItemId)).toEqual(['pi-1', 'pi-2']);
    expect(result.value.candidates[0]?.amount).toBe(40);
    expect(result.value.candidates[1]?.amount).toBe(60);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const badAmount = await reverseMatchHandler(
      { tenantId: 't-1', fundPlanId: 'fp-1', targetAmount: -5, currency: 'CNY' },
      deps,
    );
    expect(badAmount.ok).toBe(false);
    if (badAmount.ok) return;
    expect(badAmount.error.code).toBe('INVALID_ARGUMENT');

    const badCurrency = await reverseMatchHandler(
      { tenantId: 't-1', fundPlanId: 'fp-1', targetAmount: 10, currency: 'cny' },
      deps,
    );
    expect(badCurrency.ok).toBe(false);
    if (badCurrency.ok) return;
    expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');

    const notObject = validateReverseMatchRequest(null);
    expect('ok' in notObject && notObject.ok === false).toBe(true);
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = makeDeps();
    const payload = {
      tenantId: 't-1',
      fundPlanId: 'fp-1',
      targetAmount: 50,
      currency: 'CNY',
      idempotencyKey: 'idem-1',
    };
    const first = await reverseMatchHandler(payload, deps);
    const second = await reverseMatchHandler(payload, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value).toEqual(first.value);
    expect(second.value.requestId).toBe(first.value.requestId);
  });

  it('returns NOT_FOUND when no plan items exist', async () => {
    const deps = makeDeps();
    const result = await reverseMatchHandler(
      { tenantId: 't-1', fundPlanId: 'fp-missing', targetAmount: 10, currency: 'CNY' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });
});
