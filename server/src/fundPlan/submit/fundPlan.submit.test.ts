import { describe, expect, it } from 'vitest';
import {
  InMemoryFundPlanRepo,
  submitFundPlan,
  type FundPlanRecord,
  type SubmitFundPlanDeps,
} from './fundPlan.submit.handler.js';

function makePlan(overrides: Partial<FundPlanRecord> = {}): FundPlanRecord {
  return {
    id: 'plan-1',
    planNo: 'FP-2024-0001',
    amount: 100000,
    currency: 'CNY',
    status: 'DRAFT',
    submittedAt: null,
    version: 1,
    ...overrides,
  };
}

function makeDeps(plan: FundPlanRecord = makePlan()): SubmitFundPlanDeps {
  const repo = new InMemoryFundPlanRepo();
  repo.seed(plan);
  return {
    repo,
    now: () => new Date('2024-06-01T00:00:00.000Z'),
  };
}

describe('fundPlan.submit', () => {
  it('submits a DRAFT plan successfully', async () => {
    const deps = makeDeps();
    const result = await submitFundPlan(
      { planId: 'plan-1', operatorId: 'user-9', idempotencyKey: 'idem-1' },
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('SUBMITTED');
    expect(result.data.planNo).toBe('FP-2024-0001');
    expect(result.data.version).toBe(2);
    expect(result.data.submittedAt).toBe('2024-06-01T00:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const result = await submitFundPlan({ planId: '', operatorId: 'user-9' }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.fields).toEqual(['planId', 'idempotencyKey']);
  });

  it('returns the same result on duplicate submission (idempotent)', async () => {
    const deps = makeDeps();
    const payload = { planId: 'plan-1', operatorId: 'user-9', idempotencyKey: 'idem-dup' };
    const first = await submitFundPlan(payload, deps);
    const second = await submitFundPlan(payload, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.submittedAt).toBe(first.data.submittedAt);
  });

  it('rejects submission of a non-DRAFT plan', async () => {
    const deps = makeDeps(makePlan({ status: 'SUBMITTED', submittedAt: '2024-05-01T00:00:00.000Z' }));
    const result = await submitFundPlan(
      { planId: 'plan-1', operatorId: 'user-9', idempotencyKey: 'idem-2' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFLICT_STATE');
  });

  it('returns NOT_FOUND for unknown plan', async () => {
    const deps = makeDeps();
    const result = await submitFundPlan(
      { planId: 'plan-missing', operatorId: 'user-9', idempotencyKey: 'idem-3' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });
});
