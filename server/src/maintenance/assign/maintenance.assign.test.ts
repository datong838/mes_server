import { describe, expect, it } from 'vitest';
import {
  assignMaintenance,
  createMaintenanceAssignHandler,
  isMaintenanceAssignError,
  type AssigneeRecord,
  type AssignmentRecord,
  type MaintenanceAssignDeps,
  type MaintenanceAssignRepo,
  type WorkOrderRecord,
} from './maintenance.assign.handler.js';

interface FakeState {
  workOrders: Map<string, WorkOrderRecord>;
  assignees: Map<string, AssigneeRecord>;
  assignments: Map<string, AssignmentRecord>;
  byIdempotencyKey: Map<string, AssignmentRecord>;
}

function createFakeRepo(state: FakeState): MaintenanceAssignRepo {
  return {
    async findWorkOrder(workOrderId: string): Promise<WorkOrderRecord | null> {
      return state.workOrders.get(workOrderId) ?? null;
    },
    async findAssignee(assigneeId: string): Promise<AssigneeRecord | null> {
      return state.assignees.get(assigneeId) ?? null;
    },
    async findByIdempotencyKey(key: string): Promise<AssignmentRecord | null> {
      return state.byIdempotencyKey.get(key) ?? null;
    },
    async saveAssignment(record: AssignmentRecord): Promise<void> {
      state.assignments.set(record.assignmentId, record);
      if (record.idempotencyKey !== null) {
        state.byIdempotencyKey.set(record.idempotencyKey, record);
      }
    },
    async markWorkOrderAssigned(workOrderId: string, assigneeId: string): Promise<void> {
      const wo = state.workOrders.get(workOrderId);
      if (wo !== undefined) {
        state.workOrders.set(workOrderId, { ...wo, assigneeId });
      }
    },
  };
}

function createDeps(): { deps: MaintenanceAssignDeps; state: FakeState } {
  const state: FakeState = {
    workOrders: new Map<string, WorkOrderRecord>([
      ['wo-1', { id: 'wo-1', status: 'open', assigneeId: null }],
      ['wo-2', { id: 'wo-2', status: 'open', assigneeId: 'tech-existing' }],
    ]),
    assignees: new Map<string, AssigneeRecord>([
      ['tech-1', { id: 'tech-1', name: 'Alice', active: true }],
      ['tech-off', { id: 'tech-off', name: 'Bob', active: false }],
    ]),
    assignments: new Map<string, AssignmentRecord>(),
    byIdempotencyKey: new Map<string, AssignmentRecord>(),
  };
  let counter = 0;
  const deps: MaintenanceAssignDeps = {
    repo: createFakeRepo(state),
    newId: () => `asg-${++counter}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
  return { deps, state };
}

describe('maintenance.assign handler', () => {
  it('assigns a work order on the happy path', async () => {
    const { deps, state } = createDeps();
    const result = await assignMaintenance(deps, {
      workOrderId: 'wo-1',
      assigneeId: 'tech-1',
      note: 'urgent',
      idempotencyKey: 'key-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.assignmentId).toBe('asg-1');
    expect(result.data.workOrderId).toBe('wo-1');
    expect(result.data.assigneeId).toBe('tech-1');
    expect(result.data.assigneeName).toBe('Alice');
    expect(result.data.note).toBe('urgent');
    expect(result.data.status).toBe('assigned');
    expect(result.data.assignedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);
    expect(state.workOrders.get('wo-1')?.assigneeId).toBe('tech-1');
    expect(state.assignments.size).toBe(1);
  });

  it('rejects invalid arguments', async () => {
    const { deps } = createDeps();
    const missing = await assignMaintenance(deps, { workOrderId: 'wo-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(isMaintenanceAssignError(missing.error)).toBe(true);
    }

    const notObject = await assignMaintenance(deps, 'nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const badType = await assignMaintenance(deps, { workOrderId: 'wo-1', assigneeId: 'tech-1', note: 42 });
    expect(badType.ok).toBe(false);
    if (!badType.ok) {
      expect(badType.error.code).toBe('INVALID_ARGUMENT');
      expect(badType.error.details?.field).toBe('note');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { deps, state } = createDeps();
    const payload = { workOrderId: 'wo-1', assigneeId: 'tech-1', idempotencyKey: 'key-dup' };
    const first = await assignMaintenance(deps, payload);
    const second = await assignMaintenance(deps, payload);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.data.assignmentId).toBe(first.data.assignmentId);
    expect(second.data.idempotentReplay).toBe(true);
    expect(state.assignments.size).toBe(1);

    const conflicting = await assignMaintenance(deps, {
      workOrderId: 'wo-1',
      assigneeId: 'tech-off',
      idempotencyKey: 'key-dup',
    });
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('CONFLICT_IDEMPOTENCY');
    }
  });

  it('reports domain errors for missing or already-assigned work orders', async () => {
    const { deps } = createDeps();
    const missingWo = await assignMaintenance(deps, { workOrderId: 'wo-x', assigneeId: 'tech-1' });
    expect(missingWo.ok).toBe(false);
    if (!missingWo.ok) {
      expect(missingWo.error.code).toBe('WORK_ORDER_NOT_FOUND');
    }

    const already = await assignMaintenance(deps, { workOrderId: 'wo-2', assigneeId: 'tech-1' });
    expect(already.ok).toBe(false);
    if (!already.ok) {
      expect(already.error.code).toBe('WORK_ORDER_ALREADY_ASSIGNED');
    }

    const inactive = await assignMaintenance(deps, { workOrderId: 'wo-1', assigneeId: 'tech-off' });
    expect(inactive.ok).toBe(false);
    if (!inactive.ok) {
      expect(inactive.error.code).toBe('ASSIGNEE_NOT_FOUND');
    }
  });

  it('exposes a bound handler factory', async () => {
    const { deps } = createDeps();
    const handler = createMaintenanceAssignHandler(deps);
    const result = await handler({ workOrderId: 'wo-1', assigneeId: 'tech-1' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe('assigned');
    }
  });
});
