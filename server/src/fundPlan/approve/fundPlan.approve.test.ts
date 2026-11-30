import { describe, expect, it } from 'vitest';
import {
  FundPlanApproveHandler,
  FundPlanApproveService,
  InMemoryFundPlanRepo,
  validateApproveRequest,
  type Clock,
  type FundPlanRecord,
} from './fundPlan.approve.handler.js';

const fixedClock: Clock = { now: () => new Date('2024-01-01T00:00:00.000Z') };

function setup(seed: FundPlanRecord[] = []): {
  handler: FundPlanApproveHandler;
  repo: InMemoryFundPlanRepo;
} {
  const repo = new InMemoryFundPlanRepo();
  for (const record of seed) {
    repo.seed(record);
  }
  const service = new FundPlanApproveService(repo, fixedClock);
  return { handler: new FundPlanApproveHandler(service), repo };
}

const pendingPlan = (id: string): FundPlanRecord => ({
  id,
  status: 'PENDING',
  approverId: null,
  approvedAt: null,
  idempotencyKey: null,
});

describe('fundPlan.approve handler', () => {
  it('approves a pending fund plan (normal path)', async () => {
    const { handler } = setup([pendingPlan('fp-1')]);
    const result = await handler.handle({
      fundPlanId: 'fp-1',
      approverId: 'user-9',
      idempotencyKey: 'key-1',
      comment: 'looks good',
    });
    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    const data = result.body.data as Record<string, unknown>;
    expect(data.fundPlanId).toBe('fp-1');
    expect(data.status).toBe('APPROVED');
    expect(data.approverId).toBe('user-9');
    expect(data.approvedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with 400', async () => {
    const { handler } = setup([pendingPlan('fp-1')]);
    const result = await handler.handle({ fundPlanId: '', approverId: 'user-9' });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('INVALID_ARGUMENT');
    expect(() => validateApproveRequest(null)).toThrowError(/object/);
  });

  it('is idempotent on repeated submission with same key', async () => {
    const { handler } = setup([pendingPlan('fp-1')]);
    const payload = {
      fundPlanId: 'fp-1',
      approverId: 'user-9',
      idempotencyKey: 'key-1',
    };
    const first = await handler.handle(payload);
    const second = await handler.handle(payload);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual(first.body.data);
  });

  it('returns 404 when fund plan missing', async () => {
    const { handler } = setup();
    const result = await handler.handle({
      fundPlanId: 'missing',
      approverId: 'user-9',
      idempotencyKey: 'key-x',
    });
    expect(result.status).toBe(404);
    expect(result.body.code).toBe('FUND_PLAN_NOT_FOUND');
  });

  it('returns 409 when already approved by another key', async () => {
    const { handler } = setup([
      {
        id: 'fp-1',
        status: 'APPROVED',
        approverId: 'user-1',
        approvedAt: '2023-12-31T00:00:00.000Z',
        idempotencyKey: 'other-key',
      },
    ]);
    const result = await handler.handle({
      fundPlanId: 'fp-1',
      approverId: 'user-9',
      idempotencyKey: 'key-2',
    });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('ALREADY_APPROVED');
  });
});
