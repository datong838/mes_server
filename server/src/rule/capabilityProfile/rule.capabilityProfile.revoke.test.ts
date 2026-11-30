import { describe, expect, it } from 'vitest';
import {
  InMemoryCapabilityProfileRepo,
  createRevokeCapabilityProfileHandler,
  validateRevokeRequest,
  type CapabilityProfileRecord,
  type RevokeCapabilityProfileRequest,
} from './rule.capabilityProfile.revoke.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeRepo(): InMemoryCapabilityProfileRepo {
  const repo = new InMemoryCapabilityProfileRepo();
  const record: CapabilityProfileRecord = {
    profileId: 'prof-1',
    tenantId: 'tenant-a',
    capabilityKey: 'rule.evaluate',
    status: 'active',
    revokedAt: null,
    revokeReason: null,
    version: 1,
  };
  repo.seed(record);
  return repo;
}

function makeHandler(repo: InMemoryCapabilityProfileRepo) {
  return createRevokeCapabilityProfileHandler({
    repo,
    clock: { now: () => FIXED_NOW },
    idGen: { next: () => 'generated-id' },
  });
}

function validRequest(overrides: Partial<RevokeCapabilityProfileRequest> = {}): RevokeCapabilityProfileRequest {
  return {
    tenantId: 'tenant-a',
    profileId: 'prof-1',
    reason: 'policy violation',
    operatorId: 'admin@example.com',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

describe('rule.capabilityProfile.revoke handler', () => {
  it('revokes an active profile (happy path)', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('revoked');
    expect(result.value.profileId).toBe('prof-1');
    expect(result.value.revokedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.revokeReason).toBe('policy violation');
    expect(result.value.version).toBe(2);
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant-a', 'prof-1');
    expect(stored?.status).toBe('revoked');
  });

  it('rejects invalid arguments', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const missingTenant = await handler({ ...validRequest(), tenantId: '' });
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) {
      expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');
      expect(missingTenant.error.details?.field).toBe('tenantId');
    }

    const badReason = await handler({ ...validRequest(), reason: '   ' });
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) {
      expect(badReason.error.code).toBe('INVALID_ARGUMENT');
      expect(badReason.error.details?.field).toBe('reason');
    }

    const shortKey = await handler({ ...validRequest(), idempotencyKey: 'short' });
    expect(shortKey.ok).toBe(false);
    if (!shortKey.ok) {
      expect(shortKey.error.code).toBe('INVALID_ARGUMENT');
      expect(shortKey.error.details?.field).toBe('idempotencyKey');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);
    const req = validRequest();

    const first = await handler(req);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotentReplay).toBe(false);
    expect(first.value.version).toBe(2);

    const second = await handler(req);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(2);
    expect(second.value.revokedAt).toBe(first.value.revokedAt);

    const stored = await repo.findById('tenant-a', 'prof-1');
    expect(stored?.version).toBe(2);
  });

  it('returns NOT_FOUND for unknown profile', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const result = await handler(validRequest({ profileId: 'prof-missing' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('validateRevokeRequest trims reason and returns normalized value', () => {
    const result = validateRevokeRequest(validRequest({ reason: '  spaced reason  ' }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.reason).toBe('spaced reason');
    }
  });
});
