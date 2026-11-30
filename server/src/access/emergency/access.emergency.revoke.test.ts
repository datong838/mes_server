import { describe, expect, it } from 'vitest';

import {
  InMemoryEmergencyGrantRepo,
  createEmergencyRevokeHandler,
  type Clock,
  type EmergencyGrantRecord,
} from './access.emergency.revoke.handler.js';

const FIXED_NOW = new Date('2025-01-01T00:00:00.000Z');

const fixedClock: Clock = { now: () => FIXED_NOW };

function makeGrant(overrides: Partial<EmergencyGrantRecord> = {}): EmergencyGrantRecord {
  return {
    grantId: 'grant-001',
    tenantId: 'tenant-a',
    subjectId: 'user-42',
    resourceId: 'prod-db',
    status: 'active',
    reason: 'incident-1234 break-glass',
    createdAt: '2024-12-31T23:00:00.000Z',
    expiresAt: '2025-01-01T01:00:00.000Z',
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    version: 1,
    ...overrides,
  };
}

function setup(seed: EmergencyGrantRecord = makeGrant()) {
  const repo = new InMemoryEmergencyGrantRepo();
  repo.seed(seed);
  const handler = createEmergencyRevokeHandler({ repo, clock: fixedClock });
  return { repo, handler };
}

const validRequest = {
  grantId: 'grant-001',
  tenantId: 'tenant-a',
  operatorId: 'admin-7',
  reason: 'security incident resolved',
};

describe('access.emergency.revoke handler', () => {
  it('revokes an active grant (happy path)', async () => {
    const { repo, handler } = setup();

    const result = await handler(validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      grantId: 'grant-001',
      status: 'revoked',
      revokedAt: FIXED_NOW.toISOString(),
      revokedBy: 'admin-7',
      idempotent: false,
      version: 2,
    });

    const persisted = await repo.findById('grant-001');
    expect(persisted?.status).toBe('revoked');
    expect(persisted?.revokeReason).toBe('security incident resolved');
    expect(persisted?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = setup();

    const missingReason = await handler({
      grantId: 'grant-001',
      tenantId: 'tenant-a',
      operatorId: 'admin-7',
    });
    expect(missingReason.ok).toBe(false);
    if (!missingReason.ok) {
      expect(missingReason.error.code).toBe('INVALID_ARGUMENT');
      expect(missingReason.error.details?.['field']).toBe('reason');
    }

    const badGrantId = await handler({ ...validRequest, grantId: 'bad id!' });
    expect(badGrantId.ok).toBe(false);
    if (!badGrantId.ok) {
      expect(badGrantId.error.code).toBe('INVALID_ARGUMENT');
      expect(badGrantId.error.details?.['field']).toBe('grantId');
    }

    const notAnObject = await handler('nope');
    expect(notAnObject.ok).toBe(false);
    if (!notAnObject.ok) {
      expect(notAnObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated revoke submissions', async () => {
    const { repo, handler } = setup();

    const first = await handler(validRequest);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotent).toBe(false);
    expect(first.value.version).toBe(2);

    const second = await handler(validRequest);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotent).toBe(true);
    expect(second.value.version).toBe(2);
    expect(second.value.revokedAt).toBe(first.value.revokedAt);

    const persisted = await repo.findById('grant-001');
    expect(persisted?.version).toBe(2);
  });

  it('returns NOT_FOUND for unknown grant and TENANT_MISMATCH for foreign tenant', async () => {
    const { handler } = setup();

    const notFound = await handler({ ...validRequest, grantId: 'grant-999' });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('NOT_FOUND');
    }

    const mismatch = await handler({ ...validRequest, tenantId: 'tenant-b' });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe('TENANT_MISMATCH');
    }
  });

  it('rejects revoking an expired grant with GRANT_EXPIRED', async () => {
    const { handler } = setup(
      makeGrant({ expiresAt: '2024-12-31T23:30:00.000Z' }),
    );

    const result = await handler(validRequest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('GRANT_EXPIRED');
    }
  });
});
