import { describe, expect, it } from 'vitest';
import {
  InMemoryRevokeAssignmentStore,
  createRevokeAssignmentHandler,
  type AssignmentRecord,
  type RevokeAssignmentRequest,
} from './access.role.revokeAssignment.handler.js';

function seedAssignment(store: InMemoryRevokeAssignmentStore, overrides: Partial<AssignmentRecord> = {}): AssignmentRecord {
  const record: AssignmentRecord = {
    assignmentId: 'asg-1',
    tenantId: 'tenant-1',
    subjectId: 'user-1',
    roleId: 'role-admin',
    status: 'active',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
  void store.saveAssignment(record);
  return record;
}

function makeHandler(store: InMemoryRevokeAssignmentStore) {
  let counter = 0;
  return createRevokeAssignmentHandler({
    store,
    newId: () => `id-${++counter}`,
    now: () => '2024-06-01T12:00:00.000Z',
  });
}

const baseRequest: RevokeAssignmentRequest = {
  tenantId: 'tenant-1',
  assignmentId: 'asg-1',
  operatorId: 'admin-1',
  reason: 'left company',
  idempotencyKey: 'idem-1',
};

describe('access.role.revokeAssignment handler', () => {
  it('revokes an active assignment (normal path)', async () => {
    const store = new InMemoryRevokeAssignmentStore();
    seedAssignment(store);
    const handler = makeHandler(store);

    const result = await handler({ ...baseRequest });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('revoked');
    expect(result.data.idempotencyKey).toBe('idem-1');
    expect(result.data.receiptId).toBeTruthy();
    expect(result.data.assignment.status).toBe('revoked');
    expect(result.data.assignment.revokedBy).toBe('admin-1');
    expect(result.data.assignment.revokeReason).toBe('left company');

    const persisted = await store.getAssignment('tenant-1', 'asg-1');
    expect(persisted?.status).toBe('revoked');
  });

  it('rejects invalid arguments', async () => {
    const store = new InMemoryRevokeAssignmentStore();
    seedAssignment(store);
    const handler = makeHandler(store);

    const missingTenant = await handler({ ...baseRequest, tenantId: '' });
    expect(missingTenant.ok).toBe(false);
    if (missingTenant.ok) return;
    expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');

    const missingAssignment = await handler({ ...baseRequest, assignmentId: '   ' });
    expect(missingAssignment.ok).toBe(false);
    if (missingAssignment.ok) return;
    expect(missingAssignment.error.code).toBe('INVALID_ARGUMENT');

    const missingOperator = await handler({ ...baseRequest, operatorId: '' });
    expect(missingOperator.ok).toBe(false);
    if (missingOperator.ok) return;
    expect(missingOperator.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with same key', async () => {
    const store = new InMemoryRevokeAssignmentStore();
    seedAssignment(store);
    const handler = makeHandler(store);

    const first = await handler({ ...baseRequest });
    const second = await handler({ ...baseRequest });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    expect(second.data.resultKind).toBe('revoked');
  });

  it('returns already_revoked for a previously revoked assignment', async () => {
    const store = new InMemoryRevokeAssignmentStore();
    seedAssignment(store, { status: 'revoked', revokedAt: '2024-02-01T00:00:00.000Z' });
    const handler = makeHandler(store);

    const result = await handler({ ...baseRequest, idempotencyKey: 'idem-2' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('already_revoked');
  });

  it('reports ASSIGNMENT_NOT_FOUND for unknown assignment', async () => {
    const store = new InMemoryRevokeAssignmentStore();
    const handler = makeHandler(store);

    const result = await handler({ ...baseRequest });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ASSIGNMENT_NOT_FOUND');
  });

  it('detects idempotency key reuse with different payload', async () => {
    const store = new InMemoryRevokeAssignmentStore();
    seedAssignment(store);
    const handler = makeHandler(store);

    const first = await handler({ ...baseRequest });
    expect(first.ok).toBe(true);

    const conflict = await handler({ ...baseRequest, reason: 'different reason' });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
