import { describe, expect, it } from 'vitest';
import {
  createAllocationService,
  createDefaultReverseHandler,
  createInMemoryAllocationRepo,
  createReverseHandler,
  isHandlerError,
  type AllocationRecord,
  type ReverseAllocationRequest,
} from './energy.allocation.reverse.handler.js';

function seedRecord(overrides: Partial<AllocationRecord> = {}): AllocationRecord {
  return {
    id: 'alloc-1',
    tenantId: 'tenant-a',
    period: '2024-01',
    status: 'active',
    amount: 120.5,
    reversedBy: null,
    reversedAt: null,
    version: 1,
    ...overrides,
  };
}

function validRequest(overrides: Partial<ReverseAllocationRequest> = {}): ReverseAllocationRequest {
  return {
    tenantId: 'tenant-a',
    allocationId: 'alloc-1',
    reason: 'meter reading correction',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('energy.allocation.reverse handler', () => {
  it('正常路径：冲销成功并返回 reversed 状态', async () => {
    const handler = createDefaultReverseHandler([seedRecord()]);
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.allocationId).toBe('alloc-1');
    expect(result.value.status).toBe('reversed');
    expect(result.value.idempotentReplay).toBe(false);
    expect(result.value.reversalId.length).toBeGreaterThan(0);
    expect(result.value.reversedAt.length).toBeGreaterThan(0);
  });

  it('参数非法：缺少 allocationId 返回 INVALID_ARGUMENT', async () => {
    const handler = createDefaultReverseHandler([seedRecord()]);
    const bad = { tenantId: 'tenant-a', reason: 'x', idempotencyKey: 'k' };
    const result = await handler.handle(bad);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.message).toContain('allocationId');
  });

  it('参数非法：非对象入参返回 INVALID_ARGUMENT', async () => {
    const handler = createDefaultReverseHandler([seedRecord()]);
    const result = await handler.handle(null);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：同一 idempotencyKey 返回首次结果且标记 replay', async () => {
    const handler = createDefaultReverseHandler([seedRecord()]);
    const req = validRequest();
    const first = await handler.handle(req);
    const second = await handler.handle(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.reversalId).toBe(first.value.reversalId);
    expect(second.value.reversedAt).toBe(first.value.reversedAt);
    expect(second.value.idempotentReplay).toBe(true);
  });

  it('记录不存在返回 NOT_FOUND', async () => {
    const handler = createDefaultReverseHandler([seedRecord()]);
    const result = await handler.handle(validRequest({ allocationId: 'missing' }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('已冲销记录再次冲销（不同幂等键）返回 CONFLICT', async () => {
    const handler = createDefaultReverseHandler([seedRecord()]);
    const first = await handler.handle(validRequest({ idempotencyKey: 'idem-a' }));
    expect(first.ok).toBe(true);

    const second = await handler.handle(validRequest({ idempotencyKey: 'idem-b' }));
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('CONFLICT');
  });

  it('service 层并发版本冲突返回 CONFLICT', async () => {
    const repo = createInMemoryAllocationRepo([seedRecord()]);
    const service = createAllocationService({
      repo,
      newId: () => 'rev-fixed',
      now: () => new Date('2024-02-01T00:00:00.000Z'),
    });
    const handler = createReverseHandler({ service });

    // 先让底层版本前进，模拟并发修改
    await repo.markReversed('tenant-a', 'alloc-1', 1, 'other', '2024-01-15T00:00:00.000Z');

    const result = await handler.handle(validRequest({ idempotencyKey: 'idem-c' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFLICT');
  });

  it('isHandlerError 类型守卫可正确区分错误对象', () => {
    const err = { code: 'NOT_FOUND', message: 'x' } as const;
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError({ foo: 1 })).toBe(false);
    expect(isHandlerError('boom')).toBe(false);
  });
});
