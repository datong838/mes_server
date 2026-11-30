import { describe, expect, it } from 'vitest';

import {
  InMemoryCompletionRepo,
  RejectCompletionHandler,
  createRejectCompletionHandler,
  validateRequest,
} from './maintenance.rejectCompletion.handler.js';
import type {
  MaintenanceCompletionRecord,
  RejectCompletionRequest,
} from './maintenance.rejectCompletion.handler.js';

function seedRecord(overrides?: Partial<MaintenanceCompletionRecord>): MaintenanceCompletionRecord {
  return {
    id: 'cmp-1',
    tenantId: 't-1',
    workOrderId: 'wo-1',
    status: 'submitted',
    rejectReason: null,
    rejectedBy: null,
    rejectedAt: null,
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides?: Partial<RejectCompletionRequest>): RejectCompletionRequest {
  return {
    tenantId: 't-1',
    workOrderId: 'wo-1',
    completionId: 'cmp-1',
    operatorId: 'op-1',
    reason: 'photos missing',
    expectedVersion: 1,
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

function makeHandler(seed?: readonly MaintenanceCompletionRecord[]): RejectCompletionHandler {
  const repo = new InMemoryCompletionRepo(seed ?? [seedRecord()]);
  return createRejectCompletionHandler(repo);
}

describe('maintenance.rejectCompletion', () => {
  it('正常路径：驳回成功并返回 rejected 状态', async () => {
    const handler = makeHandler();
    const res = await handler.handle(validRequest(), { traceId: 'tr-1' });

    expect(res.status).toBe(200);
    expect(res.body['ok']).toBe(true);
    const data = res.body['data'] as Record<string, unknown>;
    expect(data['completionId']).toBe('cmp-1');
    expect(data['workOrderId']).toBe('wo-1');
    expect(data['status']).toBe('rejected');
    expect(data['rejectReason']).toBe('photos missing');
    expect(data['rejectedBy']).toBe('op-1');
    expect(data['version']).toBe(2);
    expect(data['idempotentReplay']).toBe(false);
    expect(res.body['traceId']).toBe('tr-1');
  });

  it('参数非法：缺少 reason 返回 400 INVALID_ARGUMENT', async () => {
    const handler = makeHandler();
    const bad = { ...validRequest(), reason: '' };
    const res = await handler.handle(bad);

    expect(res.status).toBe(400);
    expect(res.body['ok']).toBe(false);
    expect(res.body['code']).toBe('INVALID_ARGUMENT');

    const validated = validateRequest({ tenantId: 't-1' });
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交（幂等）：相同 idempotencyKey 返回 idempotentReplay=true 且版本不变', async () => {
    const handler = makeHandler();
    const first = await handler.handle(validRequest());
    expect(first.status).toBe(200);

    const second = await handler.handle(validRequest());
    expect(second.status).toBe(200);
    const data = second.body['data'] as Record<string, unknown>;
    expect(data['idempotentReplay']).toBe(true);
    expect(data['version']).toBe(2);
    expect(data['status']).toBe('rejected');
  });

  it('版本冲突：expectedVersion 不匹配返回 409', async () => {
    const handler = makeHandler();
    const res = await handler.handle(validRequest({ expectedVersion: 99 }));
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('VERSION_CONFLICT');
  });

  it('不存在：completionId 未找到返回 404', async () => {
    const handler = makeHandler();
    const res = await handler.handle(validRequest({ completionId: 'cmp-missing' }));
    expect(res.status).toBe(404);
    expect(res.body['code']).toBe('NOT_FOUND');
  });
});
