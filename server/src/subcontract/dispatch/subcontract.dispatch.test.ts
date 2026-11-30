import { describe, expect, it } from 'vitest';

import {
  DispatchErrorCode,
  DispatchHandler,
  DispatchService,
  InMemoryDispatchRepo,
  validateDispatchRequest,
  type SubcontractTaskRecord,
} from './subcontract.dispatch.handler.js';

const FIXED_NOW = new Date('2024-06-01T08:00:00.000Z');

function makeTask(overrides: Partial<SubcontractTaskRecord> = {}): SubcontractTaskRecord {
  return {
    taskId: 'task-001',
    projectId: 'proj-001',
    subcontractorId: 'sub-000',
    status: 'pending',
    dispatchedAt: null,
    ...overrides,
  };
}

function makeHandler(): {
  handler: DispatchHandler;
  repo: InMemoryDispatchRepo;
} {
  const repo = new InMemoryDispatchRepo();
  repo.seedTask(makeTask());
  const service = new DispatchService({
    repo,
    now: () => FIXED_NOW,
    newId: () => 'dispatch-fixed-001',
  });
  return { handler: new DispatchHandler({ service }), repo };
}

const validRequest = {
  taskId: 'task-001',
  projectId: 'proj-001',
  subcontractorId: 'sub-001',
  idempotencyKey: 'idem-key-0001',
  remark: 'first dispatch',
};

describe('subcontract.dispatch handler', () => {
  it('正常路径：派工成功并返回 dispatched', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest);

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    if (!result.ok) throw new Error('unreachable');
    const body = result.body as Record<string, unknown>;
    expect(body['dispatchId']).toBe('dispatch-fixed-001');
    expect(body['taskId']).toBe('task-001');
    expect(body['subcontractorId']).toBe('sub-001');
    expect(body['status']).toBe('dispatched');
    expect(body['dispatchedAt']).toBe(FIXED_NOW.toISOString());
  });

  it('参数非法：缺少 taskId 返回 400 INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle({
      projectId: 'proj-001',
      subcontractorId: 'sub-001',
      idempotencyKey: 'idem-key-0001',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    const body = result.body as { code: string };
    expect(body.code).toBe(DispatchErrorCode.INVALID_ARGUMENT);
  });

  it('参数非法：idempotencyKey 过短被拒绝', () => {
    expect(() =>
      validateDispatchRequest({ ...validRequest, idempotencyKey: 'short' }),
    ).toThrowError(/idempotencyKey/);
  });

  it('重复提交：同一 idempotencyKey 幂等回放，不重复派工', async () => {
    const { handler } = makeHandler();
    const first = await handler.handle(validRequest);
    const second = await handler.handle(validRequest);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('unreachable');
    const firstBody = first.body as Record<string, unknown>;
    const secondBody = second.body as Record<string, unknown>;
    expect(secondBody['dispatchId']).toBe(firstBody['dispatchId']);
    expect(secondBody['status']).toBe('replayed');
    expect(secondBody['dispatchedAt']).toBe(firstBody['dispatchedAt']);
  });

  it('重复提交：同 key 不同 payload 返回 409 CONFLICT', async () => {
    const { handler } = makeHandler();
    await handler.handle(validRequest);
    const result = await handler.handle({
      ...validRequest,
      subcontractorId: 'sub-999',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    const body = result.body as { code: string };
    expect(body.code).toBe(DispatchErrorCode.CONFLICT);
  });

  it('任务不存在返回 404 NOT_FOUND', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle({
      ...validRequest,
      taskId: 'task-missing',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    const body = result.body as { code: string };
    expect(body.code).toBe(DispatchErrorCode.NOT_FOUND);
  });
});
