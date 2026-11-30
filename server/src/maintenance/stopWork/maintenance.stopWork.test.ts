import { describe, expect, it } from 'vitest';
import {
  StopWorkHandler,
  StopWorkService,
  createInMemoryDeps,
  validateStopWorkRequest,
  type StopWorkDeps,
  type WorkOrderRecord,
} from './maintenance.stopWork.handler.js';

function fixedClock(iso: string): StopWorkDeps['clock'] {
  return { now: () => new Date(iso) };
}

function seedOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    workOrderId: 'WO-1001',
    status: 'IN_PROGRESS',
    stoppedAt: null,
    stopReason: null,
    stopOperatorId: null,
    ...overrides,
  };
}

function buildHandler(seed: WorkOrderRecord[] = [seedOrder()]): StopWorkHandler {
  const deps = createInMemoryDeps(seed);
  deps.clock = fixedClock('2024-05-01T10:00:00.000Z');
  return new StopWorkHandler(new StopWorkService(deps));
}

describe('maintenance.stopWork', () => {
  it('stops an in-progress work order (happy path)', async () => {
    const handler = buildHandler();
    const res = await handler.handle(
      { workOrderId: 'WO-1001', reason: '设备故障停机', operatorId: 'OP-01' },
      { requestId: 'req-1' },
    );
    expect(res.status).toBe(200);
    expect(res.body['requestId']).toBe('req-1');
    const data = res.body['data'] as Record<string, unknown>;
    expect(data['workOrderId']).toBe('WO-1001');
    expect(data['status']).toBe('STOPPED');
    expect(data['stoppedAt']).toBe('2024-05-01T10:00:00.000Z');
    expect(data['reason']).toBe('设备故障停机');
    expect(data['operatorId']).toBe('OP-01');
    expect(data['idempotentReplay']).toBe(false);
  });

  it('rejects invalid payload with INVALID_ARGUMENT and 400', async () => {
    const handler = buildHandler();
    const res = await handler.handle({ workOrderId: 'x', reason: '', operatorId: '' });
    expect(res.status).toBe(400);
    const error = res.body['error'] as Record<string, unknown>;
    expect(error['code']).toBe('INVALID_ARGUMENT');

    const notObject = await handler.handle('not-an-object');
    expect(notObject.status).toBe(400);
    expect((notObject.body['error'] as Record<string, unknown>)['code']).toBe('INVALID_ARGUMENT');

    const badKey = validateStopWorkRequest({
      workOrderId: 'WO-1001',
      reason: 'ok reason',
      operatorId: 'OP-01',
      idempotencyKey: 'short',
    });
    expect(badKey.ok).toBe(false);
  });

  it('is idempotent on repeated submission with same idempotencyKey', async () => {
    const handler = buildHandler();
    const payload = {
      workOrderId: 'WO-1001',
      reason: '计划检修',
      operatorId: 'OP-02',
      idempotencyKey: 'idem-key-0001',
    };
    const first = await handler.handle(payload);
    expect(first.status).toBe(200);
    const firstData = first.body['data'] as Record<string, unknown>;
    expect(firstData['idempotentReplay']).toBe(false);

    const second = await handler.handle(payload);
    expect(second.status).toBe(200);
    const secondData = second.body['data'] as Record<string, unknown>;
    expect(secondData['idempotentReplay']).toBe(true);
    expect(secondData['stoppedAt']).toBe(firstData['stoppedAt']);
    expect(secondData['reason']).toBe(firstData['reason']);
  });

  it('returns 404 for unknown work order and 409 for completed one', async () => {
    const handler = buildHandler([seedOrder({ workOrderId: 'WO-2002', status: 'COMPLETED' })]);
    const missing = await handler.handle({
      workOrderId: 'WO-9999',
      reason: '停机检查',
      operatorId: 'OP-03',
    });
    expect(missing.status).toBe(404);
    expect((missing.body['error'] as Record<string, unknown>)['code']).toBe(
      'WORK_ORDER_NOT_FOUND',
    );

    const completed = await handler.handle({
      workOrderId: 'WO-2002',
      reason: '停机检查',
      operatorId: 'OP-03',
    });
    expect(completed.status).toBe(409);
    expect((completed.body['error'] as Record<string, unknown>)['code']).toBe(
      'WORK_ORDER_ALREADY_STOPPED',
    );
  });
});
