import { describe, expect, it } from 'vitest';
import {
  InMemoryAttributionPlanRepo,
  MaterialError,
  handler,
  prepareNativeAttributionPlan,
  type PrepareNativeAttributionPlanDeps,
  type PrepareNativeAttributionPlanRequest,
} from './material.prepareNativeAttributionPlan.handler.js';

function makeDeps(): PrepareNativeAttributionPlanDeps {
  let seq = 0;
  return {
    repo: new InMemoryAttributionPlanRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `plan-${++seq}`,
  };
}

function validRequest(overrides: Partial<PrepareNativeAttributionPlanRequest> = {}): PrepareNativeAttributionPlanRequest {
  return {
    tenantId: 'tenant-1',
    materialId: 'material-1',
    campaignId: 'campaign-1',
    channels: ['native', 'web'],
    requestedBy: 'user-1',
    idempotencyKey: 'idem-1',
    windowStartIso: '2024-01-01T00:00:00.000Z',
    windowEndIso: '2024-01-08T00:00:00.000Z',
    ...overrides,
  };
}

describe('material.prepareNativeAttributionPlan', () => {
  it('creates a plan on the happy path', async () => {
    const deps = makeDeps();
    const plan = await prepareNativeAttributionPlan(validRequest(), deps);

    expect(plan.planId).toBe('plan-1');
    expect(plan.tenantId).toBe('tenant-1');
    expect(plan.materialId).toBe('material-1');
    expect(plan.campaignId).toBe('campaign-1');
    expect(plan.items).toHaveLength(2);
    expect(plan.items[0]).toEqual({ channel: 'native', weight: 0.5 });
    expect(plan.items[1]).toEqual({ channel: 'web', weight: 0.5 });
    expect(plan.createdAtIso).toBe('2024-01-01T00:00:00.000Z');
    expect(plan.idempotentReplay).toBe(false);
  });

  it('rejects invalid parameters with typed error codes', async () => {
    const deps = makeDeps();

    await expect(prepareNativeAttributionPlan(null, deps)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    await expect(
      prepareNativeAttributionPlan(validRequest({ tenantId: '' }), deps),
    ).rejects.toMatchObject({ code: 'MISSING_FIELD' });

    await expect(
      prepareNativeAttributionPlan(validRequest({ channels: ['bogus' as never] }), deps),
    ).rejects.toMatchObject({ code: 'INVALID_CHANNEL' });

    await expect(
      prepareNativeAttributionPlan(
        validRequest({ windowStartIso: '2024-02-01T00:00:00.000Z', windowEndIso: '2024-01-01T00:00:00.000Z' }),
        deps,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_WINDOW' });

    const err = await prepareNativeAttributionPlan(validRequest({ windowStartIso: 'not-a-date' }), deps).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(MaterialError);
    expect((err as MaterialError).code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const first = await prepareNativeAttributionPlan(validRequest(), deps);
    const second = await prepareNativeAttributionPlan(validRequest(), deps);

    expect(second.planId).toBe(first.planId);
    expect(second.idempotentReplay).toBe(true);

    const res = await handler(validRequest(), deps);
    expect(res.status).toBe(200);
    expect((res.body['data'] as { planId: string }).planId).toBe(first.planId);
  });

  it('rejects idempotency key reuse with a conflicting payload', async () => {
    const deps = makeDeps();
    await prepareNativeAttributionPlan(validRequest(), deps);

    await expect(
      prepareNativeAttributionPlan(validRequest({ materialId: 'material-2' }), deps),
    ).rejects.toMatchObject({ code: 'DUPLICATE_IDEMPOTENCY_KEY_CONFLICT' });

    const res = await handler(validRequest({ materialId: 'material-2' }), deps);
    expect(res.status).toBe(409);
    expect((res.body['error'] as { code: string }).code).toBe('DUPLICATE_IDEMPOTENCY_KEY_CONFLICT');
  });

  it('returns 201 on first creation via handler', async () => {
    const deps = makeDeps();
    const res = await handler(validRequest(), deps);
    expect(res.status).toBe(201);
    expect(res.body['ok']).toBe(true);
  });
});
