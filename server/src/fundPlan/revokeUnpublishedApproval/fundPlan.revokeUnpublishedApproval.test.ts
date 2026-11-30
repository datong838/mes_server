import { describe, expect, it } from 'vitest';
import {
  InMemoryFundPlanRepo,
  InMemoryIdempotencyStore,
  revokeUnpublishedApprovalHandler,
  revokeUnpublishedApprovalService,
  validateRequest,
  type FundPlanRecord,
  type RevokeDeps,
} from './fundPlan.revokeUnpublishedApproval.handler.js';

function makeDeps(seed?: Partial<FundPlanRecord>): RevokeDeps {
  const repo = new InMemoryFundPlanRepo();
  const record: FundPlanRecord = {
    planId: 'plan-001',
    tenantId: 'tenant-001',
    status: 'PENDING_APPROVAL',
    published: false,
    version: 3,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...seed,
  };
  repo.seed(record);
  return {
    repo,
    idempotency: new InMemoryIdempotencyStore(),
    now: () => '2024-02-01T10:00:00.000Z',
  };
}

const validRequest = {
  tenantId: 'tenant-001',
  planId: 'plan-001',
  operatorId: 'user-42',
  reason: 'approval withdrawn by owner',
  idempotencyKey: 'idem-key-1',
};

describe('fundPlan.revokeUnpublishedApproval', () => {
  it('revokes a pending-approval unpublished plan (happy path)', async () => {
    const deps = makeDeps();
    const res = await revokeUnpublishedApprovalHandler(validRequest, deps);
    expect(res.status).toBe(200);
    if (res.status !== 200) throw new Error('unexpected');
    const body = res.body as Record<string, unknown>;
    expect(body.planId).toBe('plan-001');
    expect(body.status).toBe('REVOKED');
    expect(body.version).toBe(4);
    expect(body.revokedAt).toBe('2024-02-01T10:00:00.000Z');
    expect(body.idempotentReplay).toBe(false);

    const stored = await deps.repo.findById('tenant-001', 'plan-001');
    expect(stored?.status).toBe('REVOKED');
    expect(stored?.version).toBe(4);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await revokeUnpublishedApprovalHandler(
      { tenantId: '', planId: 'plan-001', operatorId: 'user-42', idempotencyKey: 'k1' },
      deps,
    );
    expect(res.status).toBe(400);
    const body = res.body as Record<string, unknown>;
    expect(body.code).toBe('INVALID_ARGUMENT');

    expect(() => validateRequest(null)).toThrowError(/request body must be an object/);
    expect(() =>
      validateRequest({ ...validRequest, planId: 'bad id with spaces' }),
    ).toThrowError(/invalid format/);
  });

  it('is idempotent on duplicate submission with same key', async () => {
    const deps = makeDeps();
    const first = await revokeUnpublishedApprovalHandler(validRequest, deps);
    expect(first.status).toBe(200);
    const second = await revokeUnpublishedApprovalHandler(validRequest, deps);
    expect(second.status).toBe(200);
    const firstBody = first.body as Record<string, unknown>;
    const secondBody = second.body as Record<string, unknown>;
    expect(secondBody.idempotentReplay).toBe(true);
    expect(secondBody.version).toBe(firstBody.version);
    expect(secondBody.revokedAt).toBe(firstBody.revokedAt);

    const stored = await deps.repo.findById('tenant-001', 'plan-001');
    expect(stored?.version).toBe(4);
  });

  it('rejects already published plans and non-pending statuses', async () => {
    const publishedDeps = makeDeps({ published: true });
    const publishedRes = await revokeUnpublishedApprovalHandler(validRequest, publishedDeps);
    expect(publishedRes.status).toBe(409);
    expect((publishedRes.body as Record<string, unknown>).code).toBe('PLAN_ALREADY_PUBLISHED');

    const draftDeps = makeDeps({ status: 'DRAFT' });
    const draftRes = await revokeUnpublishedApprovalHandler(validRequest, draftDeps);
    expect(draftRes.status).toBe(409);
    expect((draftRes.body as Record<string, unknown>).code).toBe('PLAN_NOT_PENDING_APPROVAL');
  });

  it('returns PLAN_NOT_FOUND for unknown plan and conflicts on key reuse', async () => {
    const deps = makeDeps();
    const missing = await revokeUnpublishedApprovalHandler(
      { ...validRequest, planId: 'plan-999' },
      deps,
    );
    expect(missing.status).toBe(404);
    expect((missing.body as Record<string, unknown>).code).toBe('PLAN_NOT_FOUND');

    await revokeUnpublishedApprovalService(validateRequest(validRequest), deps);
    const conflict = await revokeUnpublishedApprovalHandler(
      { ...validRequest, planId: 'plan-002' },
      deps,
    );
    expect(conflict.status).toBe(409);
    expect((conflict.body as Record<string, unknown>).code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
