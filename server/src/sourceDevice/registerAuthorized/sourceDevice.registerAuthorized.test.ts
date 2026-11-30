import { describe, it, expect } from 'vitest';
import {
  registerAuthorized,
  InMemoryAuthorizationRepo,
  type AuthorizationRepo,
  type AuthorizationRecord,
} from './sourceDevice.registerAuthorized.handler.js';

const fixedNow = () => new Date('2024-01-01T00:00:00.000Z');

const validRequest = {
  deviceId: 'dev-abc-123',
  tenantId: 'tenant-001',
  ownerId: 'owner-42',
  scopes: ['device.read', 'device.write'],
};

describe('sourceDevice.registerAuthorized', () => {
  it('registers a new authorization on the happy path', async () => {
    const repo = new InMemoryAuthorizationRepo();
    const res = await registerAuthorized(validRequest, repo, fixedNow);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.deviceId).toBe('dev-abc-123');
    expect(res.data.tenantId).toBe('tenant-001');
    expect(res.data.ownerId).toBe('owner-42');
    expect(res.data.scopes).toEqual(['device.read', 'device.write']);
    expect(res.data.status).toBe('active');
    expect(res.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.data.idempotent).toBe(false);
    expect(res.data.authorizationId).toMatch(/^authz_[0-9a-f]{32}$/);
  });

  it('rejects invalid arguments with proper error codes', async () => {
    const repo = new InMemoryAuthorizationRepo();

    const missing = await registerAuthorized({ tenantId: 't', ownerId: 'o', scopes: ['a'] }, repo);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('MISSING_FIELD');

    const badScopes = await registerAuthorized(
      { ...validRequest, scopes: ['Bad Scope!'] },
      repo,
    );
    expect(badScopes.ok).toBe(false);
    if (!badScopes.ok) expect(badScopes.code).toBe('INVALID_ARGUMENT');

    const emptyScopes = await registerAuthorized({ ...validRequest, scopes: [] }, repo);
    expect(emptyScopes.ok).toBe(false);
    if (!emptyScopes.ok) expect(emptyScopes.code).toBe('INVALID_ARGUMENT');

    const notObject = await registerAuthorized('nope', repo);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const repo = new InMemoryAuthorizationRepo();
    const first = await registerAuthorized(validRequest, repo, fixedNow);
    const second = await registerAuthorized(validRequest, repo, fixedNow);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.idempotent).toBe(true);
    expect(second.data.authorizationId).toBe(first.data.authorizationId);
    expect(second.data.createdAt).toBe(first.data.createdAt);
  });

  it('honors client supplied idempotencyKey and dedupes scopes', async () => {
    const repo = new InMemoryAuthorizationRepo();
    const req = {
      ...validRequest,
      scopes: ['device.read', 'device.read', 'device.write'],
      idempotencyKey: 'client-key-1',
    };
    const first = await registerAuthorized(req, repo, fixedNow);
    const second = await registerAuthorized(req, repo, fixedNow);

    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.scopes).toEqual(['device.read', 'device.write']);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotent).toBe(true);
    expect(second.data.authorizationId).toBe(first.data.authorizationId);
  });

  it('maps repo duplicate-key races to DUPLICATE_CONFLICT', async () => {
    const stored: AuthorizationRecord[] = [];
    const racingRepo: AuthorizationRepo = {
      async findByIdempotencyKey() {
        return undefined;
      },
      async insert(record) {
        if (stored.length > 0) {
          throw new Error(`duplicate idempotency key: ${record.idempotencyKey}`);
        }
        stored.push(record);
      },
    };

    const first = await registerAuthorized(validRequest, racingRepo, fixedNow);
    expect(first.ok).toBe(true);

    const second = await registerAuthorized(validRequest, racingRepo, fixedNow);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('DUPLICATE_CONFLICT');
  });
});
