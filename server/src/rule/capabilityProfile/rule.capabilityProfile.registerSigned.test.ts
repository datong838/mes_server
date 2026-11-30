import { describe, expect, it } from 'vitest';

import {
  CapabilityProfileErrorCode,
  createInMemoryCapabilityProfileRepo,
  handleRegisterSignedCapabilityProfile,
  isCapabilityProfileError,
  type RegisterSignedDeps,
} from './rule.capabilityProfile.registerSigned.handler.js';

function makeDeps(): RegisterSignedDeps {
  let seq = 0;
  return {
    repo: createInMemoryCapabilityProfileRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `id-${++seq}`,
  };
}

function validBody(): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    profileKey: 'profile-a',
    version: 1,
    capabilities: ['read', 'write'],
    signature: {
      algorithm: 'ed25519',
      keyId: 'key-1',
      value: 'sig-abc',
    },
    signedAt: '2024-01-01T00:00:00.000Z',
  };
}

describe('rule.capabilityProfile.registerSigned', () => {
  it('正常路径：注册成功返回 201 与记录信息', async () => {
    const deps = makeDeps();
    const result = await handleRegisterSignedCapabilityProfile(deps, validBody());

    expect(result.status).toBe(201);
    expect(isCapabilityProfileError(result.body)).toBe(false);
    if (!isCapabilityProfileError(result.body)) {
      expect(result.body.id).toBe('id-1');
      expect(result.body.tenantId).toBe('tenant-1');
      expect(result.body.profileKey).toBe('profile-a');
      expect(result.body.version).toBe(1);
      expect(result.body.createdAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });

  it('参数非法：缺少 tenantId 返回 400 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const body = validBody();
    delete body['tenantId'];

    const result = await handleRegisterSignedCapabilityProfile(deps, body);

    expect(result.status).toBe(400);
    expect(isCapabilityProfileError(result.body)).toBe(true);
    if (isCapabilityProfileError(result.body)) {
      expect(result.body.code).toBe(CapabilityProfileErrorCode.INVALID_ARGUMENT);
    }
  });

  it('参数非法：version 非正整数返回 400', async () => {
    const deps = makeDeps();
    const body = { ...validBody(), version: 0 };

    const result = await handleRegisterSignedCapabilityProfile(deps, body);

    expect(result.status).toBe(400);
    if (isCapabilityProfileError(result.body)) {
      expect(result.body.code).toBe(CapabilityProfileErrorCode.INVALID_ARGUMENT);
    } else {
      throw new Error('expected error body');
    }
  });

  it('重复提交：相同 tenantId/profileKey/version 幂等返回 200 且 id 不变', async () => {
    const deps = makeDeps();
    const first = await handleRegisterSignedCapabilityProfile(deps, validBody());
    const second = await handleRegisterSignedCapabilityProfile(deps, validBody());

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    if (!isCapabilityProfileError(first.body) && !isCapabilityProfileError(second.body)) {
      expect(second.body.id).toBe(first.body.id);
      expect(second.body.createdAt).toBe(first.body.createdAt);
    } else {
      throw new Error('expected success bodies');
    }
  });
});
