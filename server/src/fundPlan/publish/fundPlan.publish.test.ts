import { describe, expect, it } from 'vitest';
import {
  handlePublishFundPlan,
  isFundPlanError,
  publishFundPlan,
  type FundPlanRecord,
  type FundPlanRepo,
  type PublishDeps,
} from './fundPlan.publish.handler.js';

function makeRecord(overrides: Partial<FundPlanRecord> = {}): FundPlanRecord {
  return {
    id: 'plan-1',
    planNo: 'FP-2024-001',
    name: 'Q1 Fund Plan',
    status: 'DRAFT',
    version: 1,
    publishedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRepo(initial: FundPlanRecord | null): FundPlanRepo {
  let current = initial;
  return {
    async findById(id: string): Promise<FundPlanRecord | null> {
      if (current === null || current.id !== id) {
        return null;
      }
      return { ...current };
    },
    async markPublished(id: string, publishedAt: string, version: number): Promise<FundPlanRecord | null> {
      if (current === null || current.id !== id) {
        return null;
      }
      current = { ...current, status: 'PUBLISHED', publishedAt, version, updatedAt: publishedAt };
      return { ...current };
    },
  };
}

function makeDeps(repo: FundPlanRepo): PublishDeps {
  return { repo, now: () => new Date('2024-02-01T10:00:00.000Z') };
}

describe('fundPlan.publish', () => {
  it('publishes a draft plan successfully', async () => {
    const repo = makeRepo(makeRecord());
    const result = await publishFundPlan(
      { planId: 'plan-1', operatorId: 'user-1' },
      makeDeps(repo),
    );
    expect(isFundPlanError(result)).toBe(false);
    if (isFundPlanError(result)) {
      return;
    }
    expect(result.planId).toBe('plan-1');
    expect(result.planNo).toBe('FP-2024-001');
    expect(result.status).toBe('PUBLISHED');
    expect(result.version).toBe(2);
    expect(result.publishedAt).toBe('2024-02-01T10:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const repo = makeRepo(makeRecord());
    const result = await publishFundPlan({ planId: '', operatorId: 'user-1' }, makeDeps(repo));
    expect(isFundPlanError(result)).toBe(true);
    if (!isFundPlanError(result)) {
      return;
    }
    expect(result.code).toBe('INVALID_ARGUMENT');

    const nullResult = await publishFundPlan(null, makeDeps(repo));
    expect(isFundPlanError(nullResult)).toBe(true);
    if (!isFundPlanError(nullResult)) {
      return;
    }
    expect(nullResult.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated publish (already published)', async () => {
    const repo = makeRepo(makeRecord());
    const deps = makeDeps(repo);
    const first = await publishFundPlan({ planId: 'plan-1', operatorId: 'user-1' }, deps);
    expect(isFundPlanError(first)).toBe(false);

    const second = await publishFundPlan({ planId: 'plan-1', operatorId: 'user-1' }, deps);
    expect(isFundPlanError(second)).toBe(true);
    if (!isFundPlanError(second)) {
      return;
    }
    expect(second.code).toBe('ALREADY_PUBLISHED');
  });

  it('returns PLAN_NOT_FOUND for unknown plan', async () => {
    const repo = makeRepo(null);
    const result = await publishFundPlan({ planId: 'missing', operatorId: 'user-1' }, makeDeps(repo));
    expect(isFundPlanError(result)).toBe(true);
    if (!isFundPlanError(result)) {
      return;
    }
    expect(result.code).toBe('PLAN_NOT_FOUND');
  });

  it('maps errors to HTTP status codes in handler', async () => {
    const repo = makeRepo(makeRecord());
    const ok = await handlePublishFundPlan(
      { planId: 'plan-1', operatorId: 'user-1' },
      { repo, now: () => new Date('2024-02-01T10:00:00.000Z') },
    );
    expect(ok.status).toBe(200);

    const bad = await handlePublishFundPlan({ planId: '', operatorId: 'user-1' }, { repo });
    expect(bad.status).toBe(400);

    const notFound = await handlePublishFundPlan(
      { planId: 'nope', operatorId: 'user-1' },
      { repo },
    );
    expect(notFound.status).toBe(404);
  });
});
