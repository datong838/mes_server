import { describe, it, expect, beforeEach } from 'vitest';
import {
  fundPlanReopenRemainingHandler,
  validateRequest,
  type FundPlanRecord,
  type FundPlanRepo,
  type ReopenRemainingResponse,
  type Clock,
  type IdGenerator,
} from './fundPlan.reopenRemaining.handler.js';

interface StoredReopen {
  tenantId: string;
  idempotencyKey: string;
  response: ReopenRemainingResponse;
}

class InMemoryFundPlanRepo implements FundPlanRepo {
  plans = new Map<string, FundPlanRecord>();
  idempotency = new Map<string, StoredReopen>();

  private planKey(tenantId: string, planId: string): string {
    return `${tenantId}::${planId}`;
  }

  private idemKey(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  seed(plan: FundPlanRecord): void {
    this.plans.set(this.planKey(plan.tenantId, plan.id), { ...plan });
  }

  async findById(tenantId: string, planId: string): Promise<FundPlanRecord | null> {
    const found = this.plans.get(this.planKey(tenantId, planId));
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReopenRemainingResponse | null> {
    const found = this.idempotency.get(this.idemKey(tenantId, idempotencyKey));
    return found ? { ...found.response } : null;
  }

  async saveReopen(
    tenantId: string,
    planId: string,
    expectedVersion: number,
    patch: { status: FundPlanRecord['status']; reopenedAt: string; updatedAt: string },
    idempotencyKey: string,
    response: ReopenRemainingResponse,
  ): Promise<boolean> {
    const key = this.planKey(tenantId, planId);
    const current = this.plans.get(key);
    if (!current || current.version !== expectedVersion) {
      return false;
    }
    this.plans.set(key, {
      ...current,
      status: patch.status,
      reopenedAt: patch.reopenedAt,
      updatedAt: patch.updatedAt,
      version: current.version + 1,
    });
    this.idempotency.set(this.idemKey(tenantId, idempotencyKey), {
      tenantId,
      idempotencyKey,
      response: { ...response },
    });
    return true;
  }
}

const fixedClock: Clock = { now: () => new Date('2024-06-01T00:00:00.000Z') };
const fixedIds: IdGenerator = { next: () => 'fixed-id' };

function basePlan(overrides: Partial<FundPlanRecord> = {}): FundPlanRecord {
  return {
    id: 'plan-1',
    tenantId: 'tenant-1',
    planNo: 'FP-2024-0001',
    status: 'CLOSED',
    remainingAmount: 1500.5,
    currency: 'CNY',
    version: 3,
    reopenedAt: null,
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    planId: 'plan-1',
    operatorId: 'user-9',
    reason: 'reopen remaining budget for Q3',
    idempotencyKey: 'idem-abc-1',
    ...overrides,
  };
}

describe('fundPlan.reopenRemaining handler', () => {
  let repo: InMemoryFundPlanRepo;

  beforeEach(() => {
    repo = new InMemoryFundPlanRepo();
    repo.seed(basePlan());
  });

  it('reopens remaining amount on a closed plan (happy path)', async () => {
    const result = await fundPlanReopenRemainingHandler(validRequest(), {
      repo,
      clock: fixedClock,
      ids: fixedIds,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.planId).toBe('plan-1');
    expect(result.data.planNo).toBe('FP-2024-0001');
    expect(result.data.status).toBe('APPROVED');
    expect(result.data.remainingAmount).toBe(1500.5);
    expect(result.data.version).toBe(4);
    expect(result.data.reopenedAt).toBe('2024-06-01T00:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant-1', 'plan-1');
    expect(stored?.status).toBe('APPROVED');
    expect(stored?.version).toBe(4);
    expect(stored?.reopenedAt).toBe('2024-06-01T00:00:00.000Z');
  });

  it('rejects invalid request payload with INVALID_ARGUMENT', async () => {
    const result = await fundPlanReopenRemainingHandler(
      validRequest({ planId: '', reason: 123 }),
      { repo, clock: fixedClock, ids: fixedIds },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.fields).toEqual(['planId', 'reason']);

    const nonObject = await fundPlanReopenRemainingHandler(null, { repo });
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) {
      expect(nonObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission with same key', async () => {
    const first = await fundPlanReopenRemainingHandler(validRequest(), {
      repo,
      clock: fixedClock,
      ids: fixedIds,
    });
    expect(first.ok).toBe(true);

    const second = await fundPlanReopenRemainingHandler(validRequest(), {
      repo,
      clock: fixedClock,
      ids: fixedIds,
    });
    expect(second.ok).toBe(true);
    if (!second.ok || !first.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.reopenedAt).toBe(first.data.reopenedAt);

    const stored = await repo.findById('tenant-1', 'plan-1');
    expect(stored?.version).toBe(4);
  });

  it('returns NOT_FOUND for unknown plan and INVALID_STATE for non-reopenable status', async () => {
    const notFound = await fundPlanReopenRemainingHandler(
      validRequest({ planId: 'missing-plan' }),
      { repo, clock: fixedClock, ids: fixedIds },
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    repo.seed(basePlan({ id: 'plan-2', status: 'DRAFT', version: 1 }));
    const invalidState = await fundPlanReopenRemainingHandler(
      validRequest({ planId: 'plan-2', idempotencyKey: 'idem-abc-2' }),
      { repo, clock: fixedClock, ids: fixedIds },
    );
    expect(invalidState.ok).toBe(false);
    if (!invalidState.ok) {
      expect(invalidState.error.code).toBe('INVALID_STATE');
    }
  });

  it('detects idempotency key reuse across different plans', async () => {
    const first = await fundPlanReopenRemainingHandler(validRequest(), {
      repo,
      clock: fixedClock,
      ids: fixedIds,
    });
    expect(first.ok).toBe(true);

    repo.seed(basePlan({ id: 'plan-3', planNo: 'FP-2024-0003', version: 1 }));
    const conflict = await fundPlanReopenRemainingHandler(
      validRequest({ planId: 'plan-3' }),
      { repo, clock: fixedClock, ids: fixedIds },
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('validateRequest trims fields and enforces length limits', () => {
    const ok = validateRequest(validRequest({ tenantId: '  tenant-1  ' }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.tenantId).toBe('tenant-1');
    }

    const tooLong = validateRequest(validRequest({ reason: 'x'.repeat(501) }));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.error.code).toBe('INVALID_ARGUMENT');
    }
  });
});
