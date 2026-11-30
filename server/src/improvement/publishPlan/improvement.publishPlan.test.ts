import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createPublishPlanHandler,
  newPlanId,
  type Clock,
  type HandlerDeps,
  type PlanRecord,
} from './improvement.publishPlan.handler.js';

function fixedClock(iso: string): Clock {
  return {
    now(): Date {
      return new Date(iso);
    },
  };
}

function seedDraft(planId: string): PlanRecord {
  return {
    planId,
    status: 'draft',
    version: 1,
    publishedAt: null,
    publishedBy: null,
  };
}

function depsWith(plans: PlanRecord[], iso = '2024-05-01T10:00:00.000Z'): HandlerDeps {
  const base = createInMemoryDeps(plans);
  return { ...base, clock: fixedClock(iso) };
}

describe('improvement.publishPlan handler', () => {
  it('publishes a draft plan successfully', async () => {
    const planId = newPlanId();
    const handler = createPublishPlanHandler(depsWith([seedDraft(planId)]));

    const result = await handler({ planId, operatorId: 'user-1', comment: 'go live' });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.planId).toBe(planId);
      expect(result.data.status).toBe('published');
      expect(result.data.publishedBy).toBe('user-1');
      expect(result.data.publishedAt).toBe('2024-05-01T10:00:00.000Z');
      expect(result.data.version).toBe(2);
      expect(result.data.idempotentReplay).toBe(false);
    }
  });

  it('rejects invalid arguments', async () => {
    const handler = createPublishPlanHandler(depsWith([]));

    const missingPlan = await handler({ operatorId: 'user-1' });
    expect(missingPlan.ok).toBe(false);
    if (!missingPlan.ok) {
      expect(missingPlan.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingOperator = await handler({ planId: 'p-1' });
    expect(missingOperator.ok).toBe(false);
    if (!missingOperator.ok) {
      expect(missingOperator.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays idempotently for the same idempotency key', async () => {
    const planId = newPlanId();
    const handler = createPublishPlanHandler(depsWith([seedDraft(planId)]));
    const payload = { planId, operatorId: 'user-1', idempotencyKey: 'idem-1' };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.data.idempotentReplay).toBe(false);
    }

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.data.idempotentReplay).toBe(true);
      expect(second.data.planId).toBe(planId);
      expect(second.data.version).toBe(2);
    }
  });

  it('reports not found and archived plans', async () => {
    const archived: PlanRecord = {
      planId: 'p-archived',
      status: 'archived',
      version: 3,
      publishedAt: null,
      publishedBy: null,
    };
    const handler = createPublishPlanHandler(depsWith([archived]));

    const missing = await handler({ planId: 'p-missing', operatorId: 'user-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('PLAN_NOT_FOUND');
    }

    const archivedResult = await handler({ planId: 'p-archived', operatorId: 'user-1' });
    expect(archivedResult.ok).toBe(false);
    if (!archivedResult.ok) {
      expect(archivedResult.error.code).toBe('PLAN_ARCHIVED');
    }
  });
});
