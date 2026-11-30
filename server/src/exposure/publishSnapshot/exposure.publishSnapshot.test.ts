import { describe, expect, it } from 'vitest';

import {
  createInMemorySnapshotRepo,
  createPublishSnapshotHandler,
  createPublishSnapshotService,
  isExposureError,
  validatePublishSnapshotRequest,
  type PublishSnapshotRequest,
} from './exposure.publishSnapshot.handler.js';

function buildHandler() {
  let seq = 0;
  const repo = createInMemorySnapshotRepo();
  const service = createPublishSnapshotService({
    repo,
    newId: () => `snap-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
  return createPublishSnapshotHandler({ service });
}

function validRequest(overrides: Partial<PublishSnapshotRequest> = {}): PublishSnapshotRequest {
  return {
    tenantId: 'tenant-1',
    exposureId: 'exposure-1',
    payload: { impressions: 100, clicks: 5 },
    publishedBy: 'user-1',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('exposure.publishSnapshot', () => {
  it('正常路径：发布快照返回 published 与递增版本', async () => {
    const handler = buildHandler();
    const res = await handler.handle(validRequest());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.snapshotId).toBe('snap-1');
    expect(res.data.tenantId).toBe('tenant-1');
    expect(res.data.exposureId).toBe('exposure-1');
    expect(res.data.version).toBe(1);
    expect(res.data.status).toBe('published');
    expect(res.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.data.idempotentReplay).toBe(false);
  });

  it('参数非法：缺少 tenantId / payload 非对象返回 INVALID_ARGUMENT', async () => {
    const handler = buildHandler();

    const missingTenant = await handler.handle({
      exposureId: 'exposure-1',
      payload: {},
      publishedBy: 'user-1',
      idempotencyKey: 'idem-1',
    });
    expect(missingTenant.ok).toBe(false);
    if (missingTenant.ok) return;
    expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');

    const badPayload = await handler.handle({
      tenantId: 'tenant-1',
      exposureId: 'exposure-1',
      payload: 'not-an-object',
      publishedBy: 'user-1',
      idempotencyKey: 'idem-1',
    });
    expect(badPayload.ok).toBe(false);
    if (badPayload.ok) return;
    expect(badPayload.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler.handle(null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 幂等返回同一快照', async () => {
    const handler = buildHandler();
    const first = await handler.handle(validRequest());
    const second = await handler.handle(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.data.snapshotId).toBe(first.data.snapshotId);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.idempotentReplay).toBe(true);
    expect(first.data.idempotentReplay).toBe(false);
  });

  it('校验函数与错误守卫可用', () => {
    const parsed = validatePublishSnapshotRequest(validRequest());
    expect(parsed.ok).toBe(true);

    const bad = validatePublishSnapshotRequest({ tenantId: '  ' });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(isExposureError(bad.error)).toBe(true);
    expect(isExposureError({ foo: 1 })).toBe(false);
  });
});
