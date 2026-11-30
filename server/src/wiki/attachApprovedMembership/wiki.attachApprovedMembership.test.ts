import { describe, expect, it } from 'vitest';

import {
  createInMemoryRepo,
  createWikiAttachMembershipHandler,
  WikiAttachMembershipErrorCode,
  type ApprovedMembershipRecord,
  type AttachApprovedMembershipRequest,
  type WikiSpaceRecord,
} from './wiki.attachApprovedMembership.handler.js';

const SPACE: WikiSpaceRecord = {
  wikiSpaceId: 'space-1',
  tenantId: 'tenant-1',
  archived: false,
};

const MEMBERSHIP: ApprovedMembershipRecord = {
  membershipId: 'mem-1',
  userId: 'user-1',
  role: 'editor',
  status: 'approved',
  approvedBy: 'admin-1',
  approvedAt: '2024-01-01T00:00:00.000Z',
};

function validRequest(): AttachApprovedMembershipRequest {
  return {
    wikiSpaceId: SPACE.wikiSpaceId,
    membershipId: MEMBERSHIP.membershipId,
    userId: MEMBERSHIP.userId,
    role: MEMBERSHIP.role,
    approvedBy: MEMBERSHIP.approvedBy,
    approvedAt: MEMBERSHIP.approvedAt,
  };
}

function makeHandler() {
  let seq = 0;
  const repo = createInMemoryRepo({
    spaces: [SPACE],
    memberships: [MEMBERSHIP],
  });
  const handler = createWikiAttachMembershipHandler({
    repo,
    newId: () => `att-${++seq}`,
    now: () => '2024-02-01T00:00:00.000Z',
  });
  return { handler, repo };
}

describe('wiki.attachApprovedMembership', () => {
  it('正常路径：挂载已审批成员关系', async () => {
    const { handler } = makeHandler();
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.attachmentId).toBe('att-1');
    expect(result.value.wikiSpaceId).toBe(SPACE.wikiSpaceId);
    expect(result.value.membershipId).toBe(MEMBERSHIP.membershipId);
    expect(result.value.userId).toBe(MEMBERSHIP.userId);
    expect(result.value.role).toBe('editor');
    expect(result.value.attachedAt).toBe('2024-02-01T00:00:00.000Z');
  });

  it('参数非法：缺少必填字段返回 INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();
    const bad = { ...validRequest(), membershipId: '' };
    const result = await handler.handle(bad);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(WikiAttachMembershipErrorCode.INVALID_ARGUMENT);
    expect(result.error.details?.field).toBe('membershipId');
  });

  it('参数非法：role 不在枚举内', async () => {
    const { handler } = makeHandler();
    const bad = { ...validRequest(), role: 'superadmin' };
    const result = await handler.handle(bad);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(WikiAttachMembershipErrorCode.INVALID_ARGUMENT);
    expect(result.error.details?.field).toBe('role');
  });

  it('重复提交：幂等返回同一 attachmentId', async () => {
    const { handler } = makeHandler();
    const first = await handler.handle(validRequest());
    const second = await handler.handle(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.attachmentId).toBe(first.value.attachmentId);
    expect(second.value.attachedAt).toBe(first.value.attachedAt);
  });

  it('业务校验：成员关系未审批返回 CONFLICT', async () => {
    const repo = createInMemoryRepo({
      spaces: [SPACE],
      memberships: [{ ...MEMBERSHIP, status: 'pending' }],
    });
    const handler = createWikiAttachMembershipHandler({ repo });
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(WikiAttachMembershipErrorCode.CONFLICT);
  });

  it('业务校验：空间不存在返回 NOT_FOUND', async () => {
    const repo = createInMemoryRepo({ memberships: [MEMBERSHIP] });
    const handler = createWikiAttachMembershipHandler({ repo });
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(WikiAttachMembershipErrorCode.NOT_FOUND);
  });
});
