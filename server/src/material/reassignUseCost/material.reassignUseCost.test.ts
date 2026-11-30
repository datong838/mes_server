import { describe, expect, it } from 'vitest';
import {
  createReassignUseCostHandler,
  type MaterialCostRecord,
  type MaterialRepo,
  type ReassignmentRecord,
} from './material.reassignUseCost.handler.js';

interface FakeRepoState {
  cost: MaterialCostRecord | null;
  reassignments: ReassignmentRecord[];
  applyCalls: number;
}

function createFakeRepo(state: FakeRepoState): MaterialRepo {
  return {
    async findMaterialCost(tenantId, materialId) {
      if (
        state.cost != null &&
        state.cost.tenantId === tenantId &&
        state.cost.materialId === materialId
      ) {
        return state.cost;
      }
      return null;
    },
    async findReassignmentByRequestId(tenantId, requestId) {
      const found = state.reassignments.find(
        (r) => r.tenantId === tenantId && r.requestId === requestId,
      );
      return found ?? null;
    },
    async applyReassignment(record) {
      state.applyCalls += 1;
      state.reassignments.push(record);
      state.cost = {
        tenantId: record.tenantId,
        materialId: record.materialId,
        costCenterId: record.toCostCenterId,
      };
      return record;
    },
  };
}

function makeDeps(state: FakeRepoState) {
  let seq = 0;
  return {
    repo: createFakeRepo(state),
    newId: () => `reassign-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

const validRequest = {
  tenantId: 'tenant-1',
  materialId: 'mat-1',
  fromCostCenterId: 'cc-a',
  toCostCenterId: 'cc-b',
  reason: 'cost reallocation',
  requestId: 'req-1',
};

describe('material.reassignUseCost handler', () => {
  it('applies reassignment on the happy path', async () => {
    const state: FakeRepoState = {
      cost: { tenantId: 'tenant-1', materialId: 'mat-1', costCenterId: 'cc-a' },
      reassignments: [],
      applyCalls: 0,
    };
    const handler = createReassignUseCostHandler(makeDeps(state));

    const result = await handler(validRequest);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.reassignmentId).toBe('reassign-1');
      expect(result.data.fromCostCenterId).toBe('cc-a');
      expect(result.data.toCostCenterId).toBe('cc-b');
      expect(result.data.status).toBe('applied');
      expect(result.data.appliedAt).toBe('2024-01-01T00:00:00.000Z');
    }
    expect(state.applyCalls).toBe(1);
    expect(state.cost?.costCenterId).toBe('cc-b');
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const state: FakeRepoState = {
      cost: { tenantId: 'tenant-1', materialId: 'mat-1', costCenterId: 'cc-a' },
      reassignments: [],
      applyCalls: 0,
    };
    const handler = createReassignUseCostHandler(makeDeps(state));

    const missing = await handler({ tenantId: 'tenant-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_INPUT');
    }

    const sameCenter = await handler({
      ...validRequest,
      toCostCenterId: 'cc-a',
    });
    expect(sameCenter.ok).toBe(false);
    if (!sameCenter.ok) {
      expect(sameCenter.error.code).toBe('INVALID_INPUT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_INPUT');
    }

    expect(state.applyCalls).toBe(0);
  });

  it('is idempotent for repeated requestId submissions', async () => {
    const state: FakeRepoState = {
      cost: { tenantId: 'tenant-1', materialId: 'mat-1', costCenterId: 'cc-a' },
      reassignments: [],
      applyCalls: 0,
    };
    const handler = createReassignUseCostHandler(makeDeps(state));

    const first = await handler(validRequest);
    const second = await handler(validRequest);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.reassignmentId).toBe(first.data.reassignmentId);
    }
    expect(state.applyCalls).toBe(1);
    expect(state.reassignments).toHaveLength(1);
  });

  it('returns NOT_FOUND when material does not exist', async () => {
    const state: FakeRepoState = {
      cost: null,
      reassignments: [],
      applyCalls: 0,
    };
    const handler = createReassignUseCostHandler(makeDeps(state));

    const result = await handler(validRequest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
    expect(state.applyCalls).toBe(0);
  });

  it('returns CONFLICT when current cost center mismatches', async () => {
    const state: FakeRepoState = {
      cost: { tenantId: 'tenant-1', materialId: 'mat-1', costCenterId: 'cc-z' },
      reassignments: [],
      applyCalls: 0,
    };
    const handler = createReassignUseCostHandler(makeDeps(state));

    const result = await handler(validRequest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CONFLICT');
    }
    expect(state.applyCalls).toBe(0);
  });
});
