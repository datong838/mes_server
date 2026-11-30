import { describe, expect, it } from 'vitest';
import {
  InMemoryFundPlanRepo,
  createForkRevisionHandler,
  type FundPlanRevisionRecord,
} from './fundPlan.forkRevision.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function buildRepo(): InMemoryFundPlanRepo {
  const repo = new InMemoryFundPlanRepo();
  repo.seedPlan('plan-1');
  const active: FundPlanRevisionRecord = {
    revisionId: 'rev-1',
    planId: 'plan-1',
    revisionNo: 1,
    status: 'active',
    sourceRevisionId: null,
    forkedFromRevisionId: null,
    createdAt: FIXED_NOW.toISOString(),
    createdBy: 'user-1',
  };
  repo.seedRevision(active);
  return repo;
}

function buildHandler(repo: InMemoryFundPlanRepo) {
  let counter = 0;
  return createForkRevisionHandler({
    repo,
    now: () => FIXED_NOW,
    newId: () => `rev-new-${++counter}`,
  });
}

const validInput = {
  planId: 'plan-1',
  sourceRevisionId: 'rev-1',
  operatorId: 'user-2',
  idempotencyKey: 'idem-key-0001',
  remark: 'fork for Q2',
};

describe('fundPlan.forkRevision', () => {
  it('forks an active revision successfully', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);
    const result = await handler.handle(validInput);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(201);
    expect(result.data?.revisionNo).toBe(2);
    expect(result.data?.status).toBe('draft');
    expect(result.data?.forkedFromRevisionId).toBe('rev-1');
    expect(result.data?.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);
    const result = await handler.handle({ planId: '', sourceRevisionId: 'rev-1' });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('replays idempotently on duplicate submission', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);
    const first = await handler.handle(validInput);
    const second = await handler.handle(validInput);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.status).toBe(200);
    expect(second.data?.revisionId).toBe(first.data?.revisionId);
    expect(second.data?.idempotentReplay).toBe(true);
  });

  it('returns 404 when source revision is missing', async () => {
    const repo = buildRepo();
    const handler = buildHandler(repo);
    const result = await handler.handle({ ...validInput, sourceRevisionId: 'rev-missing' });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(result.error?.code).toBe('SOURCE_REVISION_NOT_FOUND');
  });
});
