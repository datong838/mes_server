import { describe, expect, it } from 'vitest';
import {
  InMemoryIdempotencyStore,
  InMemoryPrincipalRepo,
  resumePrincipal,
  type PrincipalRecord,
  type ResumePrincipalDeps,
} from './access.principal.resume.handler.js';

function makeDeps(seed: PrincipalRecord[] = []): ResumePrincipalDeps {
  return {
    repo: new InMemoryPrincipalRepo(seed),
    idempotency: new InMemoryIdempotencyStore(),
  };
}

const suspended: PrincipalRecord = {
  principalId: 'prn_001',
  tenantId: 'tnt_001',
  status: 'suspended',
  displayName: 'Alice',
  updatedAt: '2024-01-01T00:00:00.000Z',
  version: 3,
};

describe('access.principal.resume', () => {
  it('resumes a suspended principal (happy path)', async () => {
    const deps = makeDeps([suspended]);
    const res = await resumePrincipal(deps, {
      principalId: 'prn_001',
      tenantId: 'tnt_001',
      reason: 'appeal approved',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.status).toBe('active');
    expect(res.value.resumed).toBe(true);
    expect(res.value.version).toBe(4);

    const stored = await deps.repo.findById('tnt_001', 'prn_001');
    expect(stored?.status).toBe('active');
    expect(stored?.version).toBe(4);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([suspended]);

    const missing = await resumePrincipal(deps, { tenantId: 'tnt_001' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badTenant = await resumePrincipal(deps, { principalId: 'prn_001', tenantId: 'bad tenant!' });
    expect(badTenant.ok).toBe(false);
    if (!badTenant.ok) expect(badTenant.error.code).toBe('INVALID_ARGUMENT');

    const badReason = await resumePrincipal(deps, {
      principalId: 'prn_001',
      tenantId: 'tnt_001',
      reason: 'x'.repeat(600),
    });
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) expect(badReason.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await resumePrincipal(deps, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    const deps = makeDeps([suspended]);
    const payload = { principalId: 'prn_001', tenantId: 'tnt_001', idempotencyKey: 'idem-1' };

    const first = await resumePrincipal(deps, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.resumed).toBe(true);
    expect(first.value.version).toBe(4);

    const second = await resumePrincipal(deps, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value).toEqual(first.value);

    const stored = await deps.repo.findById('tnt_001', 'prn_001');
    expect(stored?.version).toBe(4);
  });

  it('returns NOT_FOUND for unknown principal', async () => {
    const deps = makeDeps([]);
    const res = await resumePrincipal(deps, { principalId: 'prn_x', tenantId: 'tnt_001' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('NOT_FOUND');
  });

  it('refuses to resume a revoked principal', async () => {
    const deps = makeDeps([{ ...suspended, status: 'revoked' }]);
    const res = await resumePrincipal(deps, { principalId: 'prn_001', tenantId: 'tnt_001' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('PRECONDITION_FAILED');
  });
});
