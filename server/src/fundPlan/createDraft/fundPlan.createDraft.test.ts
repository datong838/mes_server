import { describe, expect, it } from 'vitest';
import {
  InMemoryFundPlanRepo,
  createFundPlanCreateDraftHandler,
  type Clock,
  type CreateDraftRequest,
  type IdGenerator,
} from './fundPlan.createDraft.handler.js';

function fixedClock(iso: string): Clock {
  return { now: () => new Date(iso) };
}

function seqIdGen(prefix: string): IdGenerator {
  let n = 0;
  return { next: () => `${prefix}-${++n}` };
}

function validRequest(overrides: Partial<CreateDraftRequest> = {}): CreateDraftRequest {
  return {
    planNo: 'FP-2024-001',
    name: '2024 年度资金计划',
    fundSource: 'CENTRAL_BUDGET',
    amount: 1500000.5,
    currency: 'CNY',
    fiscalYear: 2024,
    remark: 'first draft',
    ...overrides,
  };
}

describe('fundPlan.createDraft handler', () => {
  it('creates a draft on the happy path', async () => {
    const repo = new InMemoryFundPlanRepo();
    const handler = createFundPlanCreateDraftHandler({
      repo,
      clock: fixedClock('2024-03-01T00:00:00.000Z'),
      idGen: seqIdGen('plan'),
    });

    const res = await handler(validRequest());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status).toBe(201);
    expect(res.body.idempotent).toBe(false);
    expect(res.body.data.id).toBe('plan-1');
    expect(res.body.data.planNo).toBe('FP-2024-001');
    expect(res.body.data.status).toBe('DRAFT');
    expect(res.body.data.amount).toBe(1500000.5);
    expect(res.body.data.createdAt).toBe('2024-03-01T00:00:00.000Z');
    expect(res.body.data.updatedAt).toBe('2024-03-01T00:00:00.000Z');

    const stored = await repo.findByPlanNo('FP-2024-001');
    expect(stored).not.toBeNull();
    expect(stored?.id).toBe('plan-1');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT and field details', async () => {
    const repo = new InMemoryFundPlanRepo();
    const handler = createFundPlanCreateDraftHandler({ repo });

    const res = await handler(
      validRequest({ planNo: 'bad plan no!', amount: -5, currency: 'cny', fiscalYear: 1999 }),
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_ARGUMENT');
    expect(res.body.details).toBeDefined();
    const details = res.body.details ?? {};
    expect(Object.keys(details).sort()).toEqual(['amount', 'currency', 'fiscalYear', 'planNo']);

    const stored = await repo.findByPlanNo('bad plan no!');
    expect(stored).toBeNull();
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const repo = new InMemoryFundPlanRepo();
    const handler = createFundPlanCreateDraftHandler({
      repo,
      clock: fixedClock('2024-03-01T00:00:00.000Z'),
      idGen: seqIdGen('plan'),
    });

    const req = validRequest({ requestId: 'req-abc' });
    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.status).toBe(201);
    expect(first.body.idempotent).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.idempotent).toBe(true);
    expect(second.body.data.id).toBe(first.body.data.id);
  });

  it('returns DUPLICATE_PLAN_NO when planNo already exists under a different requestId', async () => {
    const repo = new InMemoryFundPlanRepo();
    const handler = createFundPlanCreateDraftHandler({
      repo,
      clock: fixedClock('2024-03-01T00:00:00.000Z'),
      idGen: seqIdGen('plan'),
    });

    const first = await handler(validRequest({ requestId: 'req-1' }));
    expect(first.ok).toBe(true);

    const second = await handler(validRequest({ requestId: 'req-2' }));
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('DUPLICATE_PLAN_NO');
  });
});
