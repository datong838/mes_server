import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearIdempotencyCache,
  createMemberSyncDeps,
  MemberSyncError,
  syncMembers,
  type MemberSyncDeps,
} from './member-sync.js';

describe('Q1-member-sync', () => {
  let deps: MemberSyncDeps;

  beforeEach(() => {
    deps = createMemberSyncDeps();
    clearIdempotencyCache();
  });

  it('正常路径: 首次同步新增成员，二次同步更新角色并裁剪', () => {
    const first = syncMembers(deps, {
      groupId: 'g1',
      platform: 'wecom',
      members: [
        { externalId: 'wx-a', memberId: 'u1', role: 'owner' },
        { externalId: 'wx-b', memberId: 'u2' },
      ],
      now: 1000,
    });
    expect(first.added.sort()).toEqual(['u1', 'u2']);
    expect(first.removed).toEqual([]);
    expect(first.replayed).toBe(false);

    const second = syncMembers(deps, {
      groupId: 'g1',
      platform: 'wecom',
      members: [
        { externalId: 'wx-a', memberId: 'u1', role: 'admin' },
        { externalId: 'wx-c', memberId: 'u3' },
      ],
      now: 2000,
    });
    expect(second.updated).toEqual(['u1']);
    expect(second.added).toEqual(['u3']);
    expect(second.removed).toEqual(['u2']);
    expect(deps.repo.get('g1', 'u1')?.role).toBe('admin');
    expect(deps.repo.get('g1', 'u2')).toBeUndefined();
  });

  it('参数非法: 空 groupId / 非法 platform / 重复 externalId 均报错', () => {
    expect(() =>
      syncMembers(deps, { groupId: '', platform: 'wecom', members: [] }),
    ).toThrowError(MemberSyncError);

    expect(() =>
      syncMembers(deps, {
        groupId: 'g1',
        platform: 'unknown' as never,
        members: [],
      }),
    ).toThrowError(/platform/);

    expect(() =>
      syncMembers(deps, {
        groupId: 'g1',
        platform: 'wecom',
        members: [
          { externalId: 'wx-a', memberId: 'u1' },
          { externalId: 'wx-a', memberId: 'u2' },
        ],
      }),
    ).toThrowError(/duplicate externalId/);
  });

  it('重复提交: 相同 requestId 幂等返回首次结果', () => {
    const req = {
      groupId: 'g1',
      platform: 'feishu' as const,
      members: [{ externalId: 'fs-a', memberId: 'u1' }],
      requestId: 'req-1',
      now: 500,
    };
    const r1 = syncMembers(deps, req);
    const r2 = syncMembers(deps, req);
    expect(r1.replayed).toBe(false);
    expect(r2.replayed).toBe(true);
    expect(r2.added).toEqual(r1.added);
    expect(deps.repo.listByGroup('g1')).toHaveLength(1);

    expect(() =>
      syncMembers(deps, { ...req, members: [{ externalId: 'fs-b', memberId: 'u2' }] }),
    ).toThrowError(/reused with different payload/);
  });
});
