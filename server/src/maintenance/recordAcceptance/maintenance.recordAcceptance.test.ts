import { describe, expect, it } from 'vitest';

import {
  createRecordAcceptanceHandler,
  type AcceptanceRecord,
  type HandlerDeps,
  type MaintenanceRepo,
  type WorkOrderRecord,
} from './maintenance.recordAcceptance.handler.js';

interface InMemoryRepo extends MaintenanceRepo {
  readonly acceptances: AcceptanceRecord[];
}

function createRepo(workOrders: readonly WorkOrderRecord[]): InMemoryRepo {
  const acceptances: AcceptanceRecord[] = [];
  return {
    acceptances,
    async findWorkOrder(tenantId: string, workOrderId: string): Promise<WorkOrderRecord | null> {
      return workOrders.find((w) => w.tenantId === tenantId && w.workOrderId === workOrderId) ?? null;
    },
    async findAcceptanceByIdempotencyKey(
      tenantId: string,
      idempotencyKey: string,
    ): Promise<AcceptanceRecord | null> {
      return (
        acceptances.find((a) => a.tenantId === tenantId && a.idempotencyKey === idempotencyKey) ?? null
      );
    },
    async insertAcceptance(record: AcceptanceRecord): Promise<void> {
      acceptances.push(record);
    },
  };
}

const WORK_ORDER: WorkOrderRecord = {
  tenantId: 'tenant-1',
  workOrderId: 'wo-100',
  status: 'COMPLETED',
};

function buildDeps(repo: MaintenanceRepo): HandlerDeps {
  let seq = 0;
  return {
    repo,
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    idGenerator: { next: () => `acc-${++seq}` },
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    workOrderId: 'wo-100',
    acceptanceNo: 'ACC-2024-001',
    result: 'PASS',
    inspectorId: 'inspector-7',
    inspectedAt: '2024-05-01T09:30:00.000Z',
    remark: 'all checks passed',
    idempotencyKey: 'idem-abc-123',
    ...overrides,
  };
}

describe('maintenance.recordAcceptance handler', () => {
  it('records acceptance on the happy path', async () => {
    const repo = createRepo([WORK_ORDER]);
    const handler = createRecordAcceptanceHandler(buildDeps(repo));

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.acceptanceId).toBe('acc-1');
    expect(result.value.workOrderId).toBe('wo-100');
    expect(result.value.result).toBe('PASS');
    expect(result.value.remark).toBe('all checks passed');
    expect(result.value.recordedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);
    expect(repo.acceptances).toHaveLength(1);
  });

  it('rejects invalid arguments with proper error codes', async () => {
    const repo = createRepo([WORK_ORDER]);
    const handler = createRecordAcceptanceHandler(buildDeps(repo));

    const missing = await handler(validRequest({ workOrderId: '' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
    }

    const badEnum = await handler(validRequest({ result: 'MAYBE' }));
    expect(badEnum.ok).toBe(false);
    if (!badEnum.ok) {
      expect(badEnum.error.code).toBe('INVALID_ENUM');
    }

    const badTimestamp = await handler(validRequest({ inspectedAt: 'not-a-date' }));
    expect(badTimestamp.ok).toBe(false);
    if (!badTimestamp.ok) {
      expect(badTimestamp.error.code).toBe('INVALID_TIMESTAMP');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    expect(repo.acceptances).toHaveLength(0);
  });

  it('returns WORK_ORDER_NOT_FOUND when work order is missing', async () => {
    const repo = createRepo([]);
    const handler = createRecordAcceptanceHandler(buildDeps(repo));

    const result = await handler(validRequest());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('WORK_ORDER_NOT_FOUND');
    }
    expect(repo.acceptances).toHaveLength(0);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const repo = createRepo([WORK_ORDER]);
    const handler = createRecordAcceptanceHandler(buildDeps(repo));

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.acceptanceId).toBe(first.value.acceptanceId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(repo.acceptances).toHaveLength(1);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const repo = createRepo([WORK_ORDER]);
    const handler = createRecordAcceptanceHandler(buildDeps(repo));

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflict = await handler(validRequest({ result: 'FAIL' }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
    expect(repo.acceptances).toHaveLength(1);
  });
});
