import { describe, expect, it } from 'vitest';

import {
  AdoptApprovedErrorCode,
  createAdoptApprovedHandler,
  createInMemoryStores,
  newIdempotencyKey,
  type AdoptApprovedResponse,
  type ProfileRecord,
  type ProfileVersionRecord,
} from './simulation.profile.adoptApproved.handler.js';

const TENANT = 'tenant-1';
const PROFILE = 'profile-1';
const VERSION_APPROVED = 'version-approved';
const VERSION_DRAFT = 'version-draft';

function seedData(): {
  profiles: ProfileRecord[];
  versions: ProfileVersionRecord[];
} {
  return {
    profiles: [
      {
        profileId: PROFILE,
        tenantId: TENANT,
        currentVersionId: null,
        revision: 3,
      },
    ],
    versions: [
      {
        versionId: VERSION_APPROVED,
        profileId: PROFILE,
        tenantId: TENANT,
        status: 'approved',
        adopted: false,
        revision: 1,
        approvedAt: '2024-01-01T00:00:00.000Z',
      },
      {
        versionId: VERSION_DRAFT,
        profileId: PROFILE,
        tenantId: TENANT,
        status: 'draft',
        adopted: false,
        revision: 1,
        approvedAt: null,
      },
    ],
  };
}

function makeHandler() {
  const stores = createInMemoryStores(seedData());
  const handler = createAdoptApprovedHandler({
    profileRepo: stores.profileRepo,
    idempotencyStore: stores.idempotencyStore,
    clock: { now: () => new Date('2024-06-01T12:00:00.000Z') },
  });
  return { handler, stores };
}

describe('simulation.profile.adoptApproved', () => {
  it('正常路径：采纳已审批版本并返回新 revision', async () => {
    const { handler } = makeHandler();
    const res = await handler.handle({
      tenantId: TENANT,
      profileId: PROFILE,
      versionId: VERSION_APPROVED,
      idempotencyKey: 'idem-1',
      expectedRevision: 3,
    });

    expect(res.status).toBe(200);
    const body = res.body as AdoptApprovedResponse;
    expect(body.profileId).toBe(PROFILE);
    expect(body.adoptedVersionId).toBe(VERSION_APPROVED);
    expect(body.previousVersionId).toBeNull();
    expect(body.revision).toBe(4);
    expect(body.adoptedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(body.idempotentReplay).toBe(false);
  });

  it('参数非法：缺少 versionId 返回 400 INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();
    const res = await handler.handle({
      tenantId: TENANT,
      profileId: PROFILE,
      idempotencyKey: 'idem-2',
    });

    expect(res.status).toBe(400);
    const body = res.body as { code: string; message: string };
    expect(body.code).toBe(AdoptApprovedErrorCode.INVALID_ARGUMENT);
    expect(body.message).toContain('versionId');
  });

  it('参数非法：非对象入参返回 400', async () => {
    const { handler } = makeHandler();
    const res = await handler.handle('not-an-object');

    expect(res.status).toBe(400);
    const body = res.body as { code: string };
    expect(body.code).toBe(AdoptApprovedErrorCode.INVALID_ARGUMENT);
  });

  it('重复提交（幂等）：同一 idempotencyKey 返回首次结果且标记 replay', async () => {
    const { handler } = makeHandler();
    const payload = {
      tenantId: TENANT,
      profileId: PROFILE,
      versionId: VERSION_APPROVED,
      idempotencyKey: 'idem-dup',
      expectedRevision: 3,
    };

    const first = await handler.handle(payload);
    expect(first.status).toBe(200);
    const firstBody = first.body as AdoptApprovedResponse;
    expect(firstBody.idempotentReplay).toBe(false);
    expect(firstBody.revision).toBe(4);

    const second = await handler.handle(payload);
    expect(second.status).toBe(200);
    const secondBody = second.body as AdoptApprovedResponse;
    expect(secondBody.idempotentReplay).toBe(true);
    expect(secondBody.revision).toBe(firstBody.revision);
    expect(secondBody.adoptedVersionId).toBe(firstBody.adoptedVersionId);
  });

  it('业务规则：未审批版本返回 409 VERSION_NOT_APPROVED', async () => {
    const { handler } = makeHandler();
    const res = await handler.handle({
      tenantId: TENANT,
      profileId: PROFILE,
      versionId: VERSION_DRAFT,
      idempotencyKey: 'idem-draft',
    });

    expect(res.status).toBe(409);
    const body = res.body as { code: string };
    expect(body.code).toBe(AdoptApprovedErrorCode.VERSION_NOT_APPROVED);
  });

  it('并发控制：expectedRevision 不匹配返回 409 CONFLICT', async () => {
    const { handler } = makeHandler();
    const res = await handler.handle({
      tenantId: TENANT,
      profileId: PROFILE,
      versionId: VERSION_APPROVED,
      idempotencyKey: 'idem-conflict',
      expectedRevision: 99,
    });

    expect(res.status).toBe(409);
    const body = res.body as { code: string };
    expect(body.code).toBe(AdoptApprovedErrorCode.CONFLICT);
  });

  it('资源不存在：未知 profile 返回 404 PROFILE_NOT_FOUND', async () => {
    const { handler } = makeHandler();
    const res = await handler.handle({
      tenantId: TENANT,
      profileId: 'missing-profile',
      versionId: VERSION_APPROVED,
      idempotencyKey: 'idem-missing',
    });

    expect(res.status).toBe(404);
    const body = res.body as { code: string };
    expect(body.code).toBe(AdoptApprovedErrorCode.PROFILE_NOT_FOUND);
  });

  it('newIdempotencyKey 使用注入的 id 生成器', () => {
    const key = newIdempotencyKey(() => 'fixed-key');
    expect(key).toBe('fixed-key');
    const generated = newIdempotencyKey();
    expect(typeof generated).toBe('string');
    expect(generated.length).toBeGreaterThan(0);
  });
});
