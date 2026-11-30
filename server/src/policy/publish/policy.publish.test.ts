import { describe, expect, it } from 'vitest';

import {
  InMemoryPolicyRepo,
  policyPublishHandler,
  publishPolicy,
  validatePublishRequest,
  type Clock,
  type IdGenerator,
  type PolicyRecord,
  type PublishPolicyRequest,
} from './policy.publish.handler.js';

const fixedClock: Clock = { now: () => new Date('2024-05-01T10:00:00.000Z') };
const fixedIds: IdGenerator = { next: () => 'generated-id-1' };

function draftRecord(overrides: Partial<PolicyRecord> = {}): PolicyRecord {
  return {
    id: 'pol-1',
    tenantId: 'tenant-a',
    policyKey: 'refund.policy',
    version: 1,
    status: 'draft',
    title: 'Draft title',
    content: 'Draft content',
    publishedAt: null,
    publishedBy: null,
    updatedAt: '2024-04-01T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides: Partial<PublishPolicyRequest> = {}): PublishPolicyRequest {
  return {
    tenantId: 'tenant-a',
    policyKey: 'refund.policy',
    version: 1,
    title: 'Refund Policy v1',
    content: 'Full refund within 30 days.',
    actorId: 'user-42',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

function setup(): { repo: InMemoryPolicyRepo } {
  const repo = new InMemoryPolicyRepo();
  repo.seed(draftRecord());
  return { repo };
}

describe('policy.publish handler', () => {
  it('publishes a draft policy (happy path)', async () => {
    const { repo } = setup();
    const out = await policyPublishHandler(validRequest(), {
      repo,
      clock: fixedClock,
      idGenerator: fixedIds,
    });

    expect(out.status).toBe(201);
    const body = out.body as unknown as Record<string, unknown>;
    expect(body.status).toBe('published');
    expect(body.policyId).toBe('pol-1');
    expect(body.publishedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(body.publishedBy).toBe('user-42');
    expect(body.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant-a', 'refund.policy', 1);
    expect(stored?.status).toBe('published');
    expect(stored?.title).toBe('Refund Policy v1');
  });

  it('rejects invalid arguments with 400 INVALID_ARGUMENT', async () => {
    const { repo } = setup();

    const missingTenant = await policyPublishHandler(
      { ...validRequest(), tenantId: '' },
      { repo, clock: fixedClock, idGenerator: fixedIds },
    );
    expect(missingTenant.status).toBe(400);
    expect((missingTenant.body as unknown as Record<string, unknown>).code).toBe('INVALID_ARGUMENT');

    const badVersion = await policyPublishHandler(
      { ...validRequest(), version: 0 },
      { repo, clock: fixedClock, idGenerator: fixedIds },
    );
    expect(badVersion.status).toBe(400);

    const notObject = await policyPublishHandler('nope', { repo });
    expect(notObject.status).toBe(400);

    const validated = validatePublishRequest({ ...validRequest(), idempotencyKey: 'short' });
    expect(validated.ok).toBe(false);
  });

  it('is idempotent on repeated submission with same idempotency key', async () => {
    const { repo } = setup();
    const deps = { repo, clock: fixedClock, idGenerator: fixedIds };

    const first = await policyPublishHandler(validRequest(), deps);
    expect(first.status).toBe(201);

    const second = await policyPublishHandler(validRequest(), deps);
    expect(second.status).toBe(200);
    const body = second.body as unknown as Record<string, unknown>;
    expect(body.idempotentReplay).toBe(true);
    expect(body.policyId).toBe((first.body as unknown as Record<string, unknown>).policyId);
    expect(body.publishedAt).toBe((first.body as unknown as Record<string, unknown>).publishedAt);
  });

  it('returns 404 when policy version does not exist', async () => {
    const { repo } = setup();
    const out = await policyPublishHandler(validRequest({ version: 9 }), {
      repo,
      clock: fixedClock,
      idGenerator: fixedIds,
    });
    expect(out.status).toBe(404);
    expect((out.body as unknown as Record<string, unknown>).code).toBe('POLICY_NOT_FOUND');
  });

  it('returns 409 when policy already published without idempotency replay', async () => {
    const repo = new InMemoryPolicyRepo();
    repo.seed(draftRecord({ status: 'published', publishedAt: '2024-01-01T00:00:00.000Z' }));
    const out = await policyPublishHandler(validRequest(), {
      repo,
      clock: fixedClock,
      idGenerator: fixedIds,
    });
    expect(out.status).toBe(409);
    expect((out.body as unknown as Record<string, unknown>).code).toBe('POLICY_ALREADY_PUBLISHED');
  });

  it('returns 409 IDEMPOTENCY_CONFLICT when key reused for another version', async () => {
    const repo = new InMemoryPolicyRepo();
    repo.seed(draftRecord());
    repo.seed(draftRecord({ id: 'pol-2', version: 2 }));
    const deps = { repo, clock: fixedClock, idGenerator: fixedIds };

    const first = await publishPolicy(validRequest(), deps);
    expect(first.ok).toBe(true);

    const conflict = await publishPolicy(validRequest({ version: 2 }), deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
