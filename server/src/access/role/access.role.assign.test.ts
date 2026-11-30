import { describe, expect, it } from 'vitest';

import {
  createAssignRoleHandler,
  createInMemoryAccessRoleRepo,
  type AssignRoleResponse,
  type HandlerResult,
  type RoleRecord,
} from './access.role.assign.handler.js';

const ROLES: RoleRecord[] = [
  { roleId: 'role-admin', tenantId: 'tenant-a', name: 'Admin' },
  { roleId: 'role-viewer', tenantId: 'tenant-a', name: 'Viewer' },
];

function makeHandler() {
  let counter = 0;
  const repo = createInMemoryAccessRoleRepo(ROLES);
  const handler = createAssignRoleHandler({
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => {
      counter += 1;
      return `id-${counter}`;
    },
  });
  return { handler, repo };
}

function expectOk(result: HandlerResult): AssignRoleResponse {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ok result, got ${result.error.code}`);
  }
  return result.data;
}

describe('access.role.assign handler', () => {
  it('assigns a role successfully (happy path)', () => {
    const { handler } = makeHandler();
    const result = handler({
      idempotencyKey: 'idem-1',
      roleId: 'role-admin',
      subjectId: 'user-1',
      tenantId: 'tenant-a',
      assignedBy: 'admin-1',
    });

    const data = expectOk(result);
    expect(data.resultKind).toBe('created');
    expect(data.roleId).toBe('role-admin');
    expect(data.subjectId).toBe('user-1');
    expect(data.tenantId).toBe('tenant-a');
    expect(data.assignedBy).toBe('admin-1');
    expect(data.assignedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(data.assignmentId).toBe('id-1');
    expect(data.receiptId).toBe('id-2');
    expect(data.idempotencyKey).toBe('idem-1');
  });

  it('rejects invalid input with INVALID_REQUEST', () => {
    const { handler } = makeHandler();

    const notObject = handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_REQUEST');
    }

    const missingRole = handler({
      idempotencyKey: 'idem-2',
      subjectId: 'user-1',
    });
    expect(missingRole.ok).toBe(false);
    if (!missingRole.ok) {
      expect(missingRole.error.code).toBe('INVALID_REQUEST');
      expect(missingRole.error.details).toEqual({ field: 'roleId' });
    }

    const blankSubject = handler({
      idempotencyKey: 'idem-3',
      roleId: 'role-admin',
      subjectId: '   ',
    });
    expect(blankSubject.ok).toBe(false);
    if (!blankSubject.ok) {
      expect(blankSubject.error.code).toBe('INVALID_REQUEST');
      expect(blankSubject.error.details).toEqual({ field: 'subjectId' });
    }
  });

  it('replays the same idempotency key without creating a duplicate', () => {
    const { handler, repo } = makeHandler();
    const payload = {
      idempotencyKey: 'idem-dup',
      roleId: 'role-viewer',
      subjectId: 'user-2',
      tenantId: 'tenant-a',
    };

    const first = expectOk(handler(payload));
    expect(first.resultKind).toBe('created');

    const second = expectOk(handler(payload));
    expect(second.resultKind).toBe('replayed');
    expect(second.assignmentId).toBe(first.assignmentId);
    expect(second.receiptId).toBe(first.receiptId);

    const stored = repo.findAssignment('role-viewer', 'user-2', 'tenant-a');
    expect(stored).toBeDefined();
    expect(stored?.assignmentId).toBe(first.assignmentId);
  });

  it('rejects reusing an idempotency key with a different payload', () => {
    const { handler } = makeHandler();
    expectOk(
      handler({
        idempotencyKey: 'idem-conflict',
        roleId: 'role-admin',
        subjectId: 'user-3',
        tenantId: 'tenant-a',
      }),
    );

    const conflict = handler({
      idempotencyKey: 'idem-conflict',
      roleId: 'role-viewer',
      subjectId: 'user-3',
      tenantId: 'tenant-a',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('reports ROLE_NOT_FOUND for unknown roles', () => {
    const { handler } = makeHandler();
    const result = handler({
      idempotencyKey: 'idem-missing',
      roleId: 'role-ghost',
      subjectId: 'user-4',
      tenantId: 'tenant-a',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ROLE_NOT_FOUND');
    }
  });

  it('reports ASSIGNMENT_EXISTS for a duplicate assignment with a new key', () => {
    const { handler } = makeHandler();
    expectOk(
      handler({
        idempotencyKey: 'idem-a',
        roleId: 'role-admin',
        subjectId: 'user-5',
        tenantId: 'tenant-a',
      }),
    );

    const duplicate = handler({
      idempotencyKey: 'idem-b',
      roleId: 'role-admin',
      subjectId: 'user-5',
      tenantId: 'tenant-a',
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('ASSIGNMENT_EXISTS');
    }
  });
});
