import { describe, expect, it } from 'vitest';
import {
  ApplyNativeAttributionPlanService,
  InMemoryAttributionPlanRepo,
  createApplyNativeAttributionPlanHandler,
  type ApplyNativeAttributionPlanRequest,
} from './material.applyNativeAttributionPlan.handler.js';

function buildHandler() {
  const repo = new InMemoryAttributionPlanRepo();
  let seq = 0;
  const service = new ApplyNativeAttributionPlanService({
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    generatePlanId: () => {
      seq += 1;
      return `plan_fixed_${seq}`;
    },
  });
  return { repo, service, handler: createApplyNativeAttributionPlanHandler({ service }) };
}

function validRequest(overrides: Partial<ApplyNativeAttributionPlanRequest> = {}): ApplyNativeAttributionPlanRequest {
  return {
    requestId: 'req-001',
    tenantId: 'tenant-a',
    operatorId: 'op-1',
    planName: 'native-attribution-2024',
    items: [
      { materialId: 'mat-1', nativeChannel: 'channel-x', weight: 0.6 },
      { materialId: 'mat-2', nativeChannel: 'channel-y', weight: 0.4 },
    ],
    ...overrides,
  };
}

describe('material.applyNativeAttributionPlan', () => {
  it('applies a valid plan and returns computed totals', async () => {
    const { handler } = buildHandler();
    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.data).toBeDefined();
    expect(result.data?.planId).toBe('plan_fixed_1');
    expect(result.data?.tenantId).toBe('tenant-a');
    expect(result.data?.planName).toBe('native-attribution-2024');
    expect(result.data?.itemCount).toBe(2);
    expect(result.data?.totalWeight).toBeCloseTo(1.0, 10);
    expect(result.data?.appliedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.data?.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();

    const missingItems = await handler({ ...validRequest(), items: [] });
    expect(missingItems.ok).toBe(false);
    expect(missingItems.error?.code).toBe('INVALID_ARGUMENT');

    const badWeight = await handler(
      validRequest({ items: [{ materialId: 'mat-1', nativeChannel: 'channel-x', weight: -1 }] }),
    );
    expect(badWeight.ok).toBe(false);
    expect(badWeight.error?.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    expect(notObject.error?.code).toBe('INVALID_ARGUMENT');

    const duplicateMaterial = await handler(
      validRequest({
        items: [
          { materialId: 'mat-1', nativeChannel: 'channel-x', weight: 0.5 },
          { materialId: 'mat-1', nativeChannel: 'channel-y', weight: 0.5 },
        ],
      }),
    );
    expect(duplicateMaterial.ok).toBe(false);
    expect(duplicateMaterial.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const { handler, repo } = buildHandler();
    const req = validRequest();

    const first = await handler(req);
    expect(first.ok).toBe(true);
    expect(first.data?.idempotentReplay).toBe(false);

    const second = await handler(req);
    expect(second.ok).toBe(true);
    expect(second.data?.idempotentReplay).toBe(true);
    expect(second.data?.planId).toBe(first.data?.planId);
    expect(second.data?.appliedAt).toBe(first.data?.appliedAt);

    const stored = await repo.findByRequestId(req.tenantId, req.requestId);
    expect(stored).toBeDefined();
    expect(stored?.planId).toBe(first.data?.planId);
  });
});
