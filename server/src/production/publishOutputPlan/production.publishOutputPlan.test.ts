import { describe, expect, it } from 'vitest';
import {
  InMemoryOutputPlanRepo,
  publishOutputPlan,
  validateRequest,
  type Clock,
  type OutputPlanRecord,
} from './production.publishOutputPlan.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

const fixedClock: Clock = { now: () => FIXED_NOW };

function draftPlan(overrides: Partial<OutputPlanRecord> = {}): OutputPlanRecord {
  return {
    planId: 'plan-001',
    tenantId: 'tenant-001',
    status: 'DRAFT',
    version: 1,
    publishedAt: null,
    publishedBy: null,
    idempotencyKey: null,
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    planId: 'plan-001',
    tenantId: 'tenant-001',
    operatorId: 'user-001',
    idempotencyKey: 'idem-key-0001',
    publishNote: 'release to line A',
    ...overrides,
  };
}

describe('production.publishOutputPlan - normal path', () => {
  it('publishes a draft plan and returns published payload', async () => {
    const repo = new InMemoryOutputPlanRepo();
    repo.seed(draftPlan());

    const result = await publishOutputPlan(validRequest(), {
      repo,
      clock: fixedClock,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('PUBLISHED');
    expect(result.data.planId).toBe('plan-001');
    expect(result.data.version).toBe(2);
    expect(result.data.publishedAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.publishedBy).toBe('user-001');
    expect(result.data.idempotencyKey).toBe('idem-key-0001');

    const stored = await repo.findById('tenant-001', 'plan-001');
    expect(stored?.status).toBe('PUBLISHED');
  });

  it('returns NOT_FOUND when plan does not exist', async () => {
    const repo = new InMemoryOutputPlanRepo();
    const result = await publishOutputPlan(validRequest(), {
      repo,
      clock: fixedClock,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });
});

describe('production.publishOutputPlan - invalid arguments', () => {
  it('rejects missing planId', () => {
    const result = validateRequest(validRequest({ planId: '' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.field).toBe('planId');
  });

  it('rejects malformed idempotencyKey', () => {
    const result = validateRequest(validRequest({ idempotencyKey: 'short' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details?.field).toBe('idempotencyKey');
  });

  it('rejects non-object body through handler', async () => {
    const repo = new InMemoryOutputPlanRepo();
    const result = await publishOutputPlan(null, { repo, clock: fixedClock });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });
});

describe('production.publishOutputPlan - idempotency', () => {
  it('returns same result on duplicate submission without double publish', async () => {
    const repo = new InMemoryOutputPlanRepo();
    repo.seed(draftPlan());

    const first = await publishOutputPlan(validRequest(), {
      repo,
      clock: fixedClock,
    });
    const second = await publishOutputPlan(validRequest(), {
      repo,
      clock: fixedClock,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    expect(second.data.version).toBe(2);
  });

  it('returns CONFLICT when idempotencyKey reused for another plan', async () => {
    const repo = new InMemoryOutputPlanRepo();
    repo.seed(draftPlan());
    repo.seed(draftPlan({ planId: 'plan-002' }));

    const first = await publishOutputPlan(validRequest(), {
      repo,
      clock: fixedClock,
    });
    expect(first.ok).toBe(true);

    const second = await publishOutputPlan(
      validRequest({ planId: 'plan-002' }),
      { repo, clock: fixedClock },
    );
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('CONFLICT');
  });
});
