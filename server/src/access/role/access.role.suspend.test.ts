import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createSuspendRoleHandler,
  type HandlerDeps,
  type RoleRecord,
  type SuspendRoleRequest,
} from './access.role.suspend.handler.js';

function makeDeps(seed: RoleRecord[] = []): HandlerDeps {
  const deps = createInMemoryDeps();
  for (const record of seed) {
    void deps.roleRepo.save(record);
  }
  return deps;
}

describe('access.role.suspend handler', () => {
  it('suspends an active role and returns a receipt', async () => {
    const deps = makeDeps([{ roleId: 'role-1', status: 'active' }]);
    const suspend = createSuspendRoleHandler(deps);

    const req: SuspendRoleRequest = {
      roleId: 'role-1',
      reason: 'policy violation',
      operatorId: 'admin-1',
      idempotencyKey: 'idem-1',
    };
    const result = await suspend(req);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('role.suspended');
    expect(result.data.roleId).toBe('role-1');
    expect(result.data.status).toBe('suspended');
    expect(result.data.idempotencyKey).toBe('idem-1');
    expect(result.data.receiptId.length).toBeGreaterThan(0);
    expect(typeof result.data.suspendedAt).toBe('string');

    const stored = await deps.roleRepo.findById('role-1');
    expect(stored?.status).toBe('suspended');
    expect(stored?.suspendedAt).toBe(result.data.suspendedAt);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([{ roleId: 'role-1', status: 'active' }]);
    const suspend = createSuspendRoleHandler(deps);

    const empty = await suspend({ roleId: '   ' });
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.code).toBe('INVALID_ARGUMENT');

    const missing = await suspend({} as SuspendRoleRequest);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('INVALID_ARGUMENT');

    const badType = await suspend({ roleId: 'role-1', reason: 42 as unknown as string });
    expect(badType.ok).toBe(false);
    if (badType.ok) return;
    expect(badType.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps([{ roleId: 'role-2', status: 'active' }]);
    const suspend = createSuspendRoleHandler(deps);

    const req: SuspendRoleRequest = { roleId: 'role-2', idempotencyKey: 'idem-dup' };
    const first = await suspend(req);
    const second = await suspend(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.suspendedAt).toBe(first.data.suspendedAt);
  });

  it('reports not found and non-suspendable statuses', async () => {
    const deps = makeDeps([{ roleId: 'role-draft', status: 'draft' }]);
    const suspend = createSuspendRoleHandler(deps);

    const notFound = await suspend({ roleId: 'role-missing' });
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.code).toBe('ROLE_NOT_FOUND');

    const draft = await suspend({ roleId: 'role-draft' });
    expect(draft.ok).toBe(false);
    if (draft.ok) return;
    expect(draft.code).toBe('ROLE_NOT_SUSPENDABLE');
  });
});
