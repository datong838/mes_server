import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createSuspendAssignmentHandler,
  type AssignmentRecord,
  type RoleRecord,
} from './access.role.suspendAssignment.handler.js';

const roles: readonly RoleRecord[] = [
  { roleId: 'role-1', status: 'published' },
  { roleId: 'role-archived', status: 'archived' },
];

const assignments: readonly AssignmentRecord[] = [
  { assignmentId: 'asg-1', roleId: 'role-1', status: 'active', suspendedAt: null },
  { assignmentId: 'asg-2', roleId: 'role-1', status: 'suspended', suspendedAt: '2023-12-01T00:00:00.000Z' },
  { assignmentId: 'asg-other', roleId: 'role-archived', status: 'active', suspendedAt: null },
];

function buildHandler() {
  let counter = 0;
  const deps = createInMemoryDeps({
    roles,
    assignments,
    now: new Date('2024-05-06T07:08:09.000Z'),
    newReceiptId: () => {
      counter += 1;
      return `receipt-${counter}`;
    },
  });
  return createSuspendAssignmentHandler(deps);
}

describe('access.role.suspendAssignment handler', () => {
  it('suspends an active assignment (normal path)', async () => {
    const handler = buildHandler();
    const result = await handler({
      roleId: 'role-1',
      assignmentId: 'asg-1',
      reason: 'policy violation',
      idempotencyKey: 'idem-normal',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('applied');
      expect(result.data.status).toBe('suspended');
      expect(result.data.roleId).toBe('role-1');
      expect(result.data.assignmentId).toBe('asg-1');
      expect(result.data.suspendedAt).toBe('2024-05-06T07:08:09.000Z');
      expect(result.data.idempotencyKey).toBe('idem-normal');
      expect(result.data.receiptId).toBe('receipt-1');
    }
  });

  it('rejects invalid arguments', async () => {
    const handler = buildHandler();
    const missingRole = await handler({ assignmentId: 'asg-1' });
    expect(missingRole.ok).toBe(false);
    if (!missingRole.ok) {
      expect(missingRole.code).toBe('INVALID_ARGUMENT');
    }

    const missingAssignment = await handler({ roleId: 'role-1' });
    expect(missingAssignment.ok).toBe(false);
    if (!missingAssignment.ok) {
      expect(missingAssignment.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }

    const badReason = await handler({ roleId: 'role-1', assignmentId: 'asg-1', reason: 42 });
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) {
      expect(badReason.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays the same idempotency key without re-applying', async () => {
    const handler = buildHandler();
    const first = await handler({
      roleId: 'role-1',
      assignmentId: 'asg-1',
      idempotencyKey: 'idem-dup',
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.data.resultKind).toBe('applied');
    }

    const second = await handler({
      roleId: 'role-1',
      assignmentId: 'asg-1',
      idempotencyKey: 'idem-dup',
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.data.resultKind).toBe('replayed');
      expect(second.data.receiptId).toBe('receipt-1');
    }
  });

  it('reports domain errors for missing or already suspended assignments', async () => {
    const handler = buildHandler();

    const alreadySuspended = await handler({ roleId: 'role-1', assignmentId: 'asg-2' });
    expect(alreadySuspended.ok).toBe(false);
    if (!alreadySuspended.ok) {
      expect(alreadySuspended.code).toBe('ASSIGNMENT_ALREADY_SUSPENDED');
    }

    const missingAssignment = await handler({ roleId: 'role-1', assignmentId: 'asg-missing' });
    expect(missingAssignment.ok).toBe(false);
    if (!missingAssignment.ok) {
      expect(missingAssignment.code).toBe('ASSIGNMENT_NOT_FOUND');
    }

    const mismatch = await handler({ roleId: 'role-1', assignmentId: 'asg-other' });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.code).toBe('ASSIGNMENT_ROLE_MISMATCH');
    }

    const missingRole = await handler({ roleId: 'role-missing', assignmentId: 'asg-1' });
    expect(missingRole.ok).toBe(false);
    if (!missingRole.ok) {
      expect(missingRole.code).toBe('ROLE_NOT_FOUND');
    }
  });
});
