import { describe, expect, it } from 'vitest';
import {
  handleMatchActual,
  MatchActualService,
  type FundPlanRecord,
  type FundPlanRepo,
  type MatchRecord,
} from './fundPlan.matchActual.handler.js';

class InMemoryRepo implements FundPlanRepo {
  readonly plans = new Map<string, FundPlanRecord>();
  readonly matches = new Map<string, MatchRecord>();

  async findPlan(planId: string): Promise<FundPlanRecord | null> {
    return this.plans.get(planId) ?? null;
  }

  async findMatchByRequestId(requestId: string): Promise<MatchRecord | null> {
    for (const record of this.matches.values()) {
      if (record.requestId === requestId) {
        return record;
      }
    }
    return null;
  }

  async insertMatch(record: MatchRecord): Promise<void> {
    this.matches.set(record.matchId, record);
  }
}

function seedPlan(repo: InMemoryRepo, overrides: Partial<FundPlanRecord> = {}): FundPlanRecord {
  const plan: FundPlanRecord = {
    planId: 'PLAN-0001',
    plannedAmount: 1000,
    currency: 'CNY',
    status: 'OPEN',
    ...overrides,
  };
  repo.plans.set(plan.planId, plan);
  return plan;
}

const fixedNow = () => new Date('2024-06-01T00:00:00.000Z');
let seq = 0;
const fixedId = () => `MATCH-${++seq}`;

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: 'REQ-00000001',
    planId: 'PLAN-0001',
    actualAmount: 500,
    currency: 'CNY',
    ...overrides,
  };
}

describe('fundPlan.matchActual handler', () => {
  it('matches actual amount on the happy path', async () => {
    const repo = new InMemoryRepo();
    seedPlan(repo);
    const res = await handleMatchActual({ repo, now: fixedNow, newId: fixedId }, validBody());
    expect(res.ok).toBe(true);
    expect(res.data?.status).toBe('MATCHED');
    expect(res.data?.planId).toBe('PLAN-0001');
    expect(res.data?.actualAmount).toBe(500);
    expect(res.data?.matchedAt).toBe('2024-06-01T00:00:00.000Z');
    expect(repo.matches.size).toBe(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = new InMemoryRepo();
    seedPlan(repo);
    const cases: unknown[] = [
      null,
      'not-an-object',
      validBody({ requestId: 'short' }),
      validBody({ planId: '' }),
      validBody({ actualAmount: -1 }),
      validBody({ actualAmount: Number.NaN }),
      validBody({ currency: 'cny' }),
      validBody({ matchedAt: 'not-a-date' }),
    ];
    for (const body of cases) {
      const res = await handleMatchActual({ repo, now: fixedNow, newId: fixedId }, body);
      expect(res.ok).toBe(false);
      expect(res.code).toBe('INVALID_ARGUMENT');
    }
    expect(repo.matches.size).toBe(0);
  });

  it('is idempotent for duplicate submissions with same payload', async () => {
    const repo = new InMemoryRepo();
    seedPlan(repo);
    const deps = { repo, now: fixedNow, newId: fixedId };
    const first = await handleMatchActual(deps, validBody());
    const second = await handleMatchActual(deps, validBody());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data?.matchId).toBe(first.data?.matchId);
    expect(repo.matches.size).toBe(1);
  });

  it('rejects duplicate requestId with different payload', async () => {
    const repo = new InMemoryRepo();
    seedPlan(repo);
    const deps = { repo, now: fixedNow, newId: fixedId };
    await handleMatchActual(deps, validBody());
    const res = await handleMatchActual(deps, validBody({ actualAmount: 600 }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('DUPLICATE_REQUEST');
    expect(repo.matches.size).toBe(1);
  });

  it('returns PLAN_NOT_FOUND for unknown plan', async () => {
    const repo = new InMemoryRepo();
    const res = await handleMatchActual({ repo, now: fixedNow, newId: fixedId }, validBody());
    expect(res.ok).toBe(false);
    expect(res.code).toBe('PLAN_NOT_FOUND');
  });

  it('returns AMOUNT_MISMATCH when actual exceeds planned or currency differs', async () => {
    const repo = new InMemoryRepo();
    seedPlan(repo);
    const deps = { repo, now: fixedNow, newId: fixedId };
    const over = await handleMatchActual(deps, validBody({ actualAmount: 2000 }));
    expect(over.code).toBe('AMOUNT_MISMATCH');
    const currency = await handleMatchActual(deps, validBody({ currency: 'USD' }));
    expect(currency.code).toBe('AMOUNT_MISMATCH');
    expect(repo.matches.size).toBe(0);
  });

  it('service surfaces INTERNAL_ERROR when repo throws', async () => {
    const repo = new InMemoryRepo();
    seedPlan(repo);
    const broken: FundPlanRepo = {
      findPlan: repo.findPlan.bind(repo),
      findMatchByRequestId: repo.findMatchByRequestId.bind(repo),
      insertMatch: async () => {
        throw new Error('db down');
      },
    };
    const res = await handleMatchActual({ repo: broken, now: fixedNow, newId: fixedId }, validBody());
    expect(res.ok).toBe(false);
    expect(res.code).toBe('INTERNAL_ERROR');
  });

  it('service can be constructed directly and used', async () => {
    const repo = new InMemoryRepo();
    seedPlan(repo);
    const service = new MatchActualService({ repo, now: fixedNow, newId: fixedId });
    const res = await service.matchActual({
      requestId: 'REQ-00000002',
      planId: 'PLAN-0001',
      actualAmount: 1000,
      currency: 'CNY',
    });
    expect(res.ok).toBe(true);
    expect(res.data?.actualAmount).toBe(1000);
  });
});
