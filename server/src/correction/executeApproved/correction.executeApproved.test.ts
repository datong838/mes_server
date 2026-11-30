import { describe, expect, it } from 'vitest';

import {
  CorrectionErrorCode,
  createExecuteApprovedHandler,
  createExecuteApprovedHandlerWithRepo,
  createExecuteApprovedService,
  createInMemoryCorrectionRepo,
  isCorrectionError,
  type CorrectionRecord,
  type ExecuteApprovedRequest,
} from './correction.executeApproved.handler.js';

function approvedRecord(overrides: Partial<CorrectionRecord> = {}): CorrectionRecord {
  return {
    id: 'corr-1',
    tenantId: 'tenant-1',
    status: 'approved',
    approvedBy: 'approver-1',
    approvedAt: '2024-01-01T00:00:00.000Z',
    executedAt: null,
    executionId: null,
    payload: { field: 'amount', from: 1, to: 2 },
    version: 1,
    ...overrides,
  };
}

function validRequest(overrides: Partial<ExecuteApprovedRequest> = {}): ExecuteApprovedRequest {
  return {
    tenantId: 'tenant-1',
    correctionId: 'corr-1',
    operatorId: 'op-1',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

const fixedNow = (): number => Date.parse('2024-06-01T12:00:00.000Z');
const fixedId = (): string => 'generated-id-1';

describe('correction.executeApproved handler', () => {
  it('正常路径：审批通过的纠错单执行成功', async () => {
    const handler = createExecuteApprovedHandlerWithRepo([approvedRecord()], {
      now: fixedNow,
      newId: fixedId,
    });

    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.data).toBeDefined();
    expect(result.data?.correctionId).toBe('corr-1');
    expect(result.data?.status).toBe('executed');
    expect(result.data?.executionId).toBe('idem-1');
    expect(result.data?.executedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(result.data?.replayed).toBe(false);
  });

  it('参数非法：缺少 tenantId 返回 400 INVALID_ARGUMENT', async () => {
    const handler = createExecuteApprovedHandlerWithRepo([approvedRecord()]);

    const result = await handler.handle({
      correctionId: 'corr-1',
      operatorId: 'op-1',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(CorrectionErrorCode.INVALID_ARGUMENT);
  });

  it('参数非法：非对象请求体返回 400', async () => {
    const handler = createExecuteApprovedHandlerWithRepo([approvedRecord()]);

    const result = await handler.handle('not-an-object');

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(CorrectionErrorCode.INVALID_ARGUMENT);
  });

  it('重复提交（幂等）：同一 idempotencyKey 第二次返回 replayed=true', async () => {
    const handler = createExecuteApprovedHandlerWithRepo([approvedRecord()], {
      now: fixedNow,
      newId: fixedId,
    });

    const first = await handler.handle(validRequest());
    const second = await handler.handle(validRequest());

    expect(first.ok).toBe(true);
    expect(first.data?.replayed).toBe(false);
    expect(second.ok).toBe(true);
    expect(second.data?.replayed).toBe(true);
    expect(second.data?.executionId).toBe(first.data?.executionId);
    expect(second.data?.executedAt).toBe(first.data?.executedAt);
  });

  it('纠错单不存在返回 404', async () => {
    const handler = createExecuteApprovedHandlerWithRepo([]);

    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(result.error?.code).toBe(CorrectionErrorCode.NOT_FOUND);
  });

  it('状态非 approved 返回 409 INVALID_STATE', async () => {
    const handler = createExecuteApprovedHandlerWithRepo([
      approvedRecord({ status: 'pending_approval', approvedBy: null, approvedAt: null }),
    ]);

    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    expect(result.error?.code).toBe(CorrectionErrorCode.INVALID_STATE);
  });
});

describe('correction.executeApproved service', () => {
  it('正常路径：service 直接执行并更新版本', async () => {
    const repo = createInMemoryCorrectionRepo([approvedRecord()]);
    const service = createExecuteApprovedService({ repo, now: fixedNow, newId: fixedId });

    const resp = await service.execute(validRequest());
    const stored = await repo.findById('tenant-1', 'corr-1');

    expect(resp.status).toBe('executed');
    expect(resp.replayed).toBe(false);
    expect(stored?.version).toBe(2);
    expect(stored?.executionId).toBe('idem-1');
  });

  it('参数非法：idempotencyKey 被其他纠错单占用抛 INVALID_ARGUMENT', async () => {
    const repo = createInMemoryCorrectionRepo([
      approvedRecord({ id: 'corr-2', executionId: 'idem-1', status: 'executed', executedAt: '2024-01-02T00:00:00.000Z' }),
      approvedRecord(),
    ]);
    const service = createExecuteApprovedService({ repo, now: fixedNow, newId: fixedId });

    await expect(service.execute(validRequest())).rejects.toSatisfy((err: unknown) => {
      return isCorrectionError(err) && err.code === CorrectionErrorCode.INVALID_ARGUMENT;
    });
  });

  it('重复提交（幂等）：service 层重放不产生新副作用', async () => {
    const repo = createInMemoryCorrectionRepo([approvedRecord()]);
    const service = createExecuteApprovedService({ repo, now: fixedNow, newId: fixedId });

    const first = await service.execute(validRequest());
    const second = await service.execute(validRequest());
    const stored = await repo.findById('tenant-1', 'corr-1');

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.executedAt).toBe(first.executedAt);
    expect(stored?.version).toBe(2);
  });

  it('已执行的纠错单用新 key 再次执行返回 ALREADY_EXECUTED', async () => {
    const repo = createInMemoryCorrectionRepo([
      approvedRecord({
        status: 'executed',
        executionId: 'idem-old',
        executedAt: '2024-01-02T00:00:00.000Z',
        version: 2,
      }),
    ]);
    const service = createExecuteApprovedService({ repo, now: fixedNow, newId: fixedId });

    await expect(
      service.execute(validRequest({ idempotencyKey: 'idem-new' })),
    ).rejects.toSatisfy((err: unknown) => {
      return isCorrectionError(err) && err.code === CorrectionErrorCode.ALREADY_EXECUTED;
    });
  });

  it('handler 装配：createExecuteApprovedHandler 可独立注入 service', async () => {
    const repo = createInMemoryCorrectionRepo([approvedRecord()]);
    const service = createExecuteApprovedService({ repo, now: fixedNow, newId: fixedId });
    const handler = createExecuteApprovedHandler(service);

    const result = await handler.handle(validRequest({ comment: 'ok' }));

    expect(result.ok).toBe(true);
    expect(result.data?.status).toBe('executed');
  });
});
