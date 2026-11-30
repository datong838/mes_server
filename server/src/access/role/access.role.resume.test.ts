import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createResumeRoleHandler,
  type ResumeRoleRequest,
  type RoleRecord,
} from './access.role.resume.handler.js';

function seedRole(overrides: Partial<RoleRecord> = {}): RoleRecord {
  return {
    roleId: 'role-1',
    tenantId: 'tenant-1',
    name: 'Admin',
    status: 'suspended',
    updatedAt: '2023-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ResumeRoleRequest> = {}): ResumeRoleRequest {
  return {
    roleId: 'role-1',
    tenantId: 'tenant-1',
    operatorId: 'op-1',
    ...overrides,
  };
}

describe('access.role.resume handler', () => {
  it('resumes a suspended role (normal path)', async () => {
    const deps = createInMemoryDeps([seedRole()]);
    const handler = createResumeRoleHandler(deps);

    const result = await handler(baseRequest({ idempotencyKey: 'key-1' }));

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.resultKind).toBe('resumed');
    expect(result.data.idempotencyKey).toBe('key-1');
    expect(result.data.role.status).toBe('active');
    expect(result.data.role.roleId).toBe('role-1');
    expect(result.data.receiptId.length).toBeGreaterThan(0);

    const stored = await deps.roleRepo.findById('tenant-1', 'role-1');
    expect(stored?.status).toBe('active');
  });

  it('returns already_active when role is already active', async () => {
    const deps = createInMemoryDeps([seedRole({ status: 'active' })]);
    const handler = createResumeRoleHandler(deps);

    const result = await handler(baseRequest({ idempotencyKey: 'key-active' }));

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.resultKind).toBe('already_active');
    expect(result.data.role.status).toBe('active');
  });

  it('rejects invalid request parameters', async () => {
    const deps = createInMemoryDeps([seedRole()]);
    const handler = createResumeRoleHandler(deps);

    const missingRoleId = await handler(baseRequest({ roleId: '' }));
    expect(missingRoleId.ok).toBe(false);
    if (missingRoleId.ok) {
      return;
    }
    expect(missingRoleId.code).toBe('INVALID_REQUEST');

    const missingTenant = await handler(baseRequest({ tenantId: '   ' }));
    expect(missingTenant.ok).toBe(false);
    if (missingTenant.ok) {
      return;
    }
    expect(missingTenant.code).toBe('INVALID_REQUEST');

    const missingOperator = await handler(baseRequest({ operatorId: '' }));
    expect(missingOperator.ok).toBe(false);
    if (missingOperator.ok) {
      return;
    }
    expect(missingOperator.code).toBe('INVALID_REQUEST');
  });

  it('returns ROLE_NOT_FOUND for unknown role', async () => {
    const deps = createInMemoryDeps([]);
    const handler = createResumeRoleHandler(deps);

    const result = await handler(baseRequest({ roleId: 'missing' }));

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.code).toBe('ROLE_NOT_FOUND');
  });

  it('is idempotent on duplicate submission with same idempotencyKey', async () => {
    const deps = createInMemoryDeps([seedRole()]);
    const handler = createResumeRoleHandler(deps);

    const first = await handler(baseRequest({ idempotencyKey: 'dup-key' }));
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.data.resultKind).toBe('resumed');

    const second = await handler(baseRequest({ idempotencyKey: 'dup-key' }));
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.idempotencyKey).toBe('dup-key');
  });
});
