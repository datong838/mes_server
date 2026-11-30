import { describe, expect, it } from 'vitest';
import {
  InMemoryIdempotencyStore,
  InMemoryMembershipRepo,
  createResolveTeamMembershipHandler,
  type Clock,
  type TeamMembershipRecord,
} from './resource.resolveTeamMembership.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function fixedClock(): Clock {
  return { now: () => FIXED_NOW };
}

function seedRecord(overrides: Partial<TeamMembershipRecord> = {}): TeamMembershipRecord {
  return {
    tenantId: 'tenant-1',
    teamId: 'team-1',
    userId: 'user-1',
    role: 'admin',
    active: true,
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler() {
  const repo = new InMemoryMembershipRepo();
  const idempotency = new InMemoryIdempotencyStore();
  const handler = createResolveTeamMembershipHandler({ repo, idempotency, clock: fixedClock() });
  return { repo, idempotency, handler };
}

describe('resource.resolveTeamMembership handler', () => {
  it('resolves an active membership (normal path)', async () => {
    const { repo, handler } = buildHandler();
    repo.seed(seedRecord());

    const result = await handler({ tenantId: 'tenant-1', teamId: 'team-1', userId: 'user-1' });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.member).toBe(true);
      expect(result.value.role).toBe('admin');
      expect(result.value.resolvedAt).toBe(FIXED_NOW.toISOString());
    }
  });

  it('returns member=false for unknown user', async () => {
    const { handler } = buildHandler();
    const result = await handler({ tenantId: 'tenant-1', teamId: 'team-1', userId: 'user-x' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.member).toBe(false);
      expect(result.value.role).toBeNull();
    }
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler();

    const missing = await handler({ tenantId: 'tenant-1', teamId: 'team-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(missing.error.details?.field).toBe('userId');
    }

    const badFormat = await handler({ tenantId: 'tenant-1', teamId: 'team-1', userId: 'bad user!' });
    expect(badFormat.ok).toBe(false);
    if (!badFormat.ok) {
      expect(badFormat.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with same requestId', async () => {
    const { repo, idempotency, handler } = buildHandler();
    repo.seed(seedRecord());

    const req = { tenantId: 'tenant-1', teamId: 'team-1', userId: 'user-1', requestId: 'req-abc' };
    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
    expect(idempotency.writes).toBe(1);
  });
});
