import { describe, expect, it } from 'vitest';
import {
  createFixedClock,
  createInMemoryRepo,
  createSequentialIdGenerator,
  startExecutionHandler,
  type StartExecutionDeps,
} from './production.startExecution.handler.js';

function buildDeps(): StartExecutionDeps {
  const repo = createInMemoryRepo({
    workOrders: [
      { workOrderId: 'WO-1001', lineId: 'LINE-A', status: 'PLANNED' },
      { workOrderId: 'WO-1002', lineId: 'LINE-B', status: 'PLANNED' },
      { workOrderId: 'WO-1003', lineId: 'LINE-A', status: 'COMPLETED' },
    ],
    lines: ['LINE-A', 'LINE-B'],
    operators: ['OP-01', 'OP-02'],
  });
  return {
    repo,
    clock: createFixedClock('2024-05-01T08:00:00.000Z'),
    idGen: createSequentialIdGenerator('exec'),
  };
}

const validBody = {
  workOrderId: 'WO-1001',
  lineId: 'LINE-A',
  operatorId: 'OP-01',
  idempotencyKey: 'idem-key-001',
};

describe('production.startExecution handler', () => {
  it('starts an execution on the happy path', async () => {
    const deps = buildDeps();
    const result = await startExecutionHandler(deps, validBody);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.executionId).toBe('exec-000001');
    expect(result.value.workOrderId).toBe('WO-1001');
    expect(result.value.lineId).toBe('LINE-A');
    expect(result.value.operatorId).toBe('OP-01');
    expect(result.value.status).toBe('RUNNING');
    expect(result.value.startedAt).toBe('2024-05-01T08:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);

    const wo = await deps.repo.findWorkOrder('WO-1001');
    expect(wo?.status).toBe('RUNNING');
  });

  it('rejects invalid arguments', async () => {
    const deps = buildDeps();

    const missing = await startExecutionHandler(deps, { workOrderId: 'WO-1001' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badFormat = await startExecutionHandler(deps, { ...validBody, lineId: 'LINE A!!' });
    expect(badFormat.ok).toBe(false);
    if (!badFormat.ok) {
      expect(badFormat.error.code).toBe('INVALID_ARGUMENT');
      expect(badFormat.error.details?.['field']).toBe('lineId');
    }

    const badTimestamp = await startExecutionHandler(deps, { ...validBody, startedAt: 'not-a-date' });
    expect(badTimestamp.ok).toBe(false);
    if (!badTimestamp.ok) {
      expect(badTimestamp.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await startExecutionHandler(deps, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission with the same payload', async () => {
    const deps = buildDeps();
    const first = await startExecutionHandler(deps, validBody);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await startExecutionHandler(deps, validBody);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.executionId).toBe(first.value.executionId);
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.startedAt).toBe(first.value.startedAt);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = buildDeps();
    const first = await startExecutionHandler(deps, validBody);
    expect(first.ok).toBe(true);

    const conflict = await startExecutionHandler(deps, { ...validBody, workOrderId: 'WO-1002', lineId: 'LINE-B' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('reports domain errors for unknown or non-startable work orders', async () => {
    const deps = buildDeps();

    const notFound = await startExecutionHandler(deps, { ...validBody, workOrderId: 'WO-9999' });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('WORK_ORDER_NOT_FOUND');
    }

    const notStartable = await startExecutionHandler(deps, { ...validBody, workOrderId: 'WO-1003' });
    expect(notStartable.ok).toBe(false);
    if (!notStartable.ok) {
      expect(notStartable.error.code).toBe('WORK_ORDER_NOT_STARTABLE');
    }

    const wrongLine = await startExecutionHandler(deps, { ...validBody, lineId: 'LINE-B' });
    expect(wrongLine.ok).toBe(false);
    if (!wrongLine.ok) {
      expect(wrongLine.error.code).toBe('WORK_ORDER_NOT_STARTABLE');
    }

    const unknownOperator = await startExecutionHandler(deps, { ...validBody, operatorId: 'OP-99' });
    expect(unknownOperator.ok).toBe(false);
    if (!unknownOperator.ok) {
      expect(unknownOperator.error.code).toBe('OPERATOR_NOT_FOUND');
    }
  });
});
