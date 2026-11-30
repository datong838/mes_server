import { describe, expect, it } from 'vitest';
import {
  InMemoryFundPlanRepo,
  InMemoryIdempotencyStore,
  createReviseDraftHandler,
  validateReviseDraftRequest,
  type FundPlanDraftRecord,
  type ReviseDraftResponse,
} from './fundPlan.reviseDraft.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeDraft(overrides: Partial<FundPlanDraftRecord> = {}): FundPlanDraftRecord {
  return {
    planId: 'plan-1',
    tenantId: 'tenant-1',
    title: 'Q1 Fund Plan',
    amountCents: 100_000,
    currency: 'CNY',
    status: 'DRAFT',
    revision: 1,
    remark: null,
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function setup(seed: FundPlanDraftRecord = makeDraft()) {
  const repo = new InMemoryFundPlanRepo();
  repo.seed(seed);
  const idempotency = new InMemoryIdempotencyStore();
  const handler = createReviseDraftHandler({
    repo,
    idempotency,
    clock: { now: () => FIXED_NOW },
  });
  return { repo, idempotency, handler };
}

describe('fundPlan.reviseDraft handler', () => {
  it('revises a draft successfully (happy path)', async () => {
    const { handler, repo } = setup();
    const result = await handler({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      expectedRevision: 1,
      title: 'Q1 Fund Plan (revised)',
      amountCents: 250_000,
      remark: 'adjusted',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual<ReviseDraftResponse>({
      planId: 'plan-1',
      revision: 2,
      status: 'DRAFT',
      updatedAt: FIXED_NOW.toISOString(),
    });

    const stored = await repo.findById('tenant-1', 'plan-1');
    expect(stored).not.toBeNull();
    expect(stored?.title).toBe('Q1 Fund Plan (revised)');
    expect(stored?.amountCents).toBe(250_000);
    expect(stored?.remark).toBe('adjusted');
    expect(stored?.revision).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = setup();

    const badBody = await handler('not-an-object');
    expect(badBody.ok).toBe(false);
    if (!badBody.ok) expect(badBody.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      expectedRevision: 0,
      title: 'x',
    });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) {
      expect(badRevision.error.code).toBe('INVALID_ARGUMENT');
      expect(badRevision.error.details?.field).toBe('expectedRevision');
    }

    const noFields = await handler({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      expectedRevision: 1,
    });
    expect(noFields.ok).toBe(false);
    if (!noFields.ok) expect(noFields.error.code).toBe('INVALID_ARGUMENT');

    const badCurrency = await handler({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      expectedRevision: 1,
      currency: 'cny',
    });
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');

    const direct = validateReviseDraftRequest({ tenantId: '', planId: 'p', expectedRevision: 1, title: 't' });
    expect(direct.ok).toBe(false);
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const { handler, repo } = setup();
    const payload = {
      tenantId: 'tenant-1',
      planId: 'plan-1',
      expectedRevision: 1,
      title: 'Idempotent title',
      requestId: 'req-abc',
    };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value).toEqual(first.value);

    const stored = await repo.findById('tenant-1', 'plan-1');
    expect(stored?.revision).toBe(2);
    expect(stored?.title).toBe('Idempotent title');
  });

  it('returns CONFLICT_REVISION on stale revision and NOT_FOUND for missing plan', async () => {
    const { handler } = setup();

    const stale = await handler({
      tenantId: 'tenant-1',
      planId: 'plan-1',
      expectedRevision: 99,
      title: 'stale',
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('CONFLICT_REVISION');

    const missing = await handler({
      tenantId: 'tenant-1',
      planId: 'plan-missing',
      expectedRevision: 1,
      title: 'x',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');
  });
});
