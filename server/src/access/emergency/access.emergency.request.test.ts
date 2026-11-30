import { describe, expect, it } from 'vitest';
import {
  InMemoryEmergencyRequestRepo,
  createEmergencyRequestHandler,
  validateInput,
  type Clock,
} from './access.emergency.request.handler.js';

const fixedClock: Clock = {
  now: () => new Date('2024-01-01T00:00:00.000Z'),
};

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requesterId: 'user-1',
    resourceId: 'res-1',
    scope: 'read',
    reason: 'production incident investigation',
    ttlSeconds: 600,
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('access.emergency.request', () => {
  it('正常路径：创建紧急访问申请并返回 pending 状态', async () => {
    const handler = createEmergencyRequestHandler(new InMemoryEmergencyRequestRepo(), fixedClock);
    const res = await handler.handle(validPayload());

    expect(res.ok).toBe(true);
    expect(res.data).toBeDefined();
    expect(res.data?.status).toBe('pending');
    expect(res.data?.replayed).toBe(false);
    expect(res.data?.requestId).toMatch(/[0-9a-f-]{36}/);
    expect(res.data?.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.data?.expiresAt).toBe('2024-01-01T00:10:00.000Z');
  });

  it('参数非法：缺少必填字段返回 MISSING_FIELD', async () => {
    const handler = createEmergencyRequestHandler(new InMemoryEmergencyRequestRepo(), fixedClock);
    const res = await handler.handle(validPayload({ requesterId: '' }));

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('MISSING_FIELD');
    expect(res.error?.details?.['field']).toBe('requesterId');
  });

  it('参数非法：ttlSeconds 越界返回 OUT_OF_RANGE', async () => {
    const handler = createEmergencyRequestHandler(new InMemoryEmergencyRequestRepo(), fixedClock);
    const res = await handler.handle(validPayload({ ttlSeconds: 99999 }));

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('OUT_OF_RANGE');
    expect(res.error?.details?.['field']).toBe('ttlSeconds');
  });

  it('参数非法：scope 非法返回 INVALID_ARGUMENT', async () => {
    const handler = createEmergencyRequestHandler(new InMemoryEmergencyRequestRepo(), fixedClock);
    const res = await handler.handle(validPayload({ scope: 'superuser' }));

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('INVALID_ARGUMENT');
    expect(res.error?.details?.['field']).toBe('scope');
  });

  it('重复提交（幂等）：相同 idempotencyKey 返回同一 requestId 且 replayed=true', async () => {
    const handler = createEmergencyRequestHandler(new InMemoryEmergencyRequestRepo(), fixedClock);
    const first = await handler.handle(validPayload());
    const second = await handler.handle(validPayload());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data?.replayed).toBe(true);
    expect(second.data?.requestId).toBe(first.data?.requestId);
    expect(second.data?.createdAt).toBe(first.data?.createdAt);
  });

  it('validateInput 直接校验：非对象入参抛 INVALID_ARGUMENT', () => {
    expect(() => validateInput(null)).toThrowError(/must be an object/);
    expect(() => validateInput('x')).toThrowError(/must be an object/);
  });
});
