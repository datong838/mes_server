import { describe, expect, it } from 'vitest';
import {
  handleStartWork,
  isStartWorkError,
  startWork,
  type IdempotencyStore,
  type MaintenanceWorkOrderRecord,
  type StartWorkDeps,
  type StartWorkResponse,
  type WorkOrderRepo,
} from './maintenance.startWork.handler.js';

function makeRepo(initial: MaintenanceWorkOrderRecord | null): WorkOrderRepo {
  let current = initial;
  return {
    async findById(tenantId: string, workOrderId: string) {
      if (current === null) return null;
      if (current.tenantId !== tenantId || current.id !== workOrderId) return null;
      return current;
    },
    async save(record: MaintenanceWorkOrderRecord) {
      current = record;
    },
  };
}

function makeIdempotency(): IdempotencyStore {
  const store = new Map<string, StartWorkResponse>();
  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: StartWorkResponse) {
      store.set(key, value);
    },
  };
}

function baseRecord(): MaintenanceWorkOrderRecord {
  return {
    id: 'wo-1',
    tenantId: 'tenant-1',
    assetId: 'asset-1',
    status: 'scheduled',
    assigneeId: null,
    startedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeDeps(record: MaintenanceWorkOrderRecord | null): StartWorkDeps {
  return {
    repo: makeRepo(record),
    idempotency: makeIdempotency(),
    now: () => new Date('2024-02-01T10:00:00.000Z'),
    newId: () => 'generated-id',
  };
}

describe('maintenance.startWork', () => {
  it('starts a scheduled work order (happy path)', async () => {
    const deps = makeDeps(baseRecord());
    const result = await startWork(deps, {
      tenantId: 'tenant-1',
      workOrderId: 'wo-1',
      operatorId: 'user-9',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe('in_progress');
      expect(result.data.startedAt).toBe('2024-02-01T10:00:00.000Z');
      expect(result.data.idempotentReplay).toBe(false);
    }
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps(baseRecord());
    const result = await startWork(deps, { tenantId: '', workOrderId: 'wo-1' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
    const nullResult = await startWork(deps, null);
    expect(nullResult.ok).toBe(false);
    if (!nullResult.ok) {
      expect(nullResult.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission', async () => {
    const deps = makeDeps(baseRecord());
    const body = {
      tenantId: 'tenant-1',
      workOrderId: 'wo-1',
      operatorId: 'user-9',
      idempotencyKey: 'key-1',
    };
    const first = await startWork(deps, body);
    const second = await startWork(deps, body);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.idempotentReplay).toBe(true);
      expect(second.data.startedAt).toBe(first.data.startedAt);
    }
  });

  it('returns NOT_FOUND for missing work order and INVALID_STATE for completed', async () => {
    const missing = await startWork(makeDeps(null), {
      tenantId: 'tenant-1',
      workOrderId: 'wo-x',
      operatorId: 'user-9',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
    }

    const completedRecord: MaintenanceWorkOrderRecord = { ...baseRecord(), status: 'completed' };
    const invalid = await startWork(makeDeps(completedRecord), {
      tenantId: 'tenant-1',
      workOrderId: 'wo-1',
      operatorId: 'user-9',
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.code).toBe('INVALID_STATE');
    }
  });

  it('handler delegates and error guard narrows correctly', async () => {
    const deps = makeDeps(baseRecord());
    const result = await handleStartWork({ deps }, {
      tenantId: 'tenant-1',
      workOrderId: 'wo-1',
      operatorId: 'user-9',
    });
    expect(result.ok).toBe(true);
    const err = { code: 'NOT_FOUND' as const, message: 'x' };
    expect(isStartWorkError(err)).toBe(true);
    expect(isStartWorkError({ foo: 1 })).toBe(false);
  });
});
