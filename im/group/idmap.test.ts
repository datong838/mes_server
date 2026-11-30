import { describe, expect, it } from 'vitest';
import {
  bindId,
  IdMapError,
  InMemoryIdMapStore,
  resolveMemberId,
  unbindId,
} from './idmap.js';

describe('idmap', () => {
  it('正常路径: 绑定后可解析，解绑后不可解析', () => {
    const store = new InMemoryIdMapStore();
    const m = bindId(store, {
      groupId: 'g1',
      platform: 'dingtalk',
      externalId: 'dd-1',
      memberId: 'u1',
      now: 10,
    });
    expect(m.memberId).toBe('u1');
    expect(resolveMemberId(store, 'g1', 'dingtalk', 'dd-1')).toBe('u1');
    expect(unbindId(store, 'g1', 'dingtalk', 'dd-1')).toBe(true);
    expect(resolveMemberId(store, 'g1', 'dingtalk', 'dd-1')).toBeUndefined();
  });

  it('参数非法: 空 externalId 或非法 platform 抛 INVALID_ARGUMENT', () => {
    const store = new InMemoryIdMapStore();
    expect(() =>
      bindId(store, { groupId: 'g1', platform: 'wecom', externalId: '', memberId: 'u1' }),
    ).toThrowError(IdMapError);
    expect(() =>
      bindId(store, {
        groupId: 'g1',
        platform: 'bad' as never,
        externalId: 'x',
        memberId: 'u1',
      }),
    ).toThrowError(/platform/);
  });

  it('重复提交: 相同绑定幂等，不同 memberId 冲突', () => {
    const store = new InMemoryIdMapStore();
    const a = bindId(store, {
      groupId: 'g1',
      platform: 'wecom',
      externalId: 'wx-1',
      memberId: 'u1',
      now: 1,
    });
    const b = bindId(store, {
      groupId: 'g1',
      platform: 'wecom',
      externalId: 'wx-1',
      memberId: 'u1',
      now: 2,
    });
    expect(b.boundAt).toBe(a.boundAt);
    expect(store.listByGroup('g1')).toHaveLength(1);

    expect(() =>
      bindId(store, {
        groupId: 'g1',
        platform: 'wecom',
        externalId: 'wx-1',
        memberId: 'u2',
      }),
    ).toThrowError(/already bound/);
  });
});
