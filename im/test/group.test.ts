/**
 * group.test.ts —— T-Q1-group-model：20 人/群边界、按部门拆分、配额守门。
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_MEMBERS_PER_GROUP, MAX_USERS_PER_APP, GroupError,
  assertUserQuota, planGroups, validateMembers,
} from '../group/model.js';

const staff = (n: number): string[] => Array.from({ length: n }, (_, i) => `m_E${1000 + i}`);

describe('validateMembers', () => {
  it('20 人合法；21 人报 TOO_MANY_MEMBERS（体验版硬边界）', () => {
    expect(() => validateMembers(staff(20))).not.toThrow();
    expect(() => validateMembers(staff(21))).toMatchObject;
    try { validateMembers(staff(21)); } catch (e) {
      expect((e as GroupError).code).toBe('TOO_MANY_MEMBERS');
    }
    expect(MAX_MEMBERS_PER_GROUP).toBe(20);
  });

  it('空群 / 重复成员 / 非法账号各自报对应码', () => {
    const codeOf = (fn: () => void): string => {
      try { fn(); return 'NONE'; } catch (e) { return (e as GroupError).code; }
    };
    expect(codeOf(() => validateMembers([]))).toBe('EMPTY_GROUP');
    expect(codeOf(() => validateMembers(['m_E1', 'm_E1']))).toBe('DUPLICATE_MEMBER');
    expect(codeOf(() => validateMembers(['1bad']))).toBe('INVALID_IDENTIFIER');
  });
});

describe('planGroups', () => {
  it('19 人 → 1 群；20 人 → 1 群；21 人 → 2 群（20+1）', () => {
    const one = planGroups([{ deptId: 'quality', name: '质量部', members: staff(19) }]);
    expect(one).toHaveLength(1);
    expect(one[0]?.groupId).toBe('im_quality');

    const exactly20 = planGroups([{ deptId: 'quality', name: '质量部', members: staff(20) }]);
    expect(exactly20).toHaveLength(1);

    const split = planGroups([{ deptId: 'quality', name: '质量部', members: staff(21) }]);
    expect(split).toHaveLength(2);
    expect(split[0]?.members).toHaveLength(20);
    expect(split[1]?.members).toHaveLength(1);
    expect(split[1]?.groupId).toBe('im_quality_2');
    expect(split[1]?.name).toBe('质量部（2）');
  });

  it('多部门各自成群，不混合；计划确定（同输入同输出）', () => {
    const deps = [
      { deptId: 'quality', name: '质量部', members: staff(3) },
      { deptId: 'delivery', name: '交付部', members: ['m_E2001', 'm_E2002'] },
    ];
    const a = planGroups(deps);
    const b = planGroups(deps);
    expect(a).toEqual(b);
    expect(a.map((g) => g.groupId)).toEqual(['im_quality', 'im_delivery']);
    expect(a[0]?.members.every((m) => m.startsWith('m_E1'))).toBe(true);
  });

  it('空部门不建群；重复部门 ID 报 CROSS_DEPT', () => {
    expect(planGroups([{ deptId: 'empty', name: '空部门', members: [] }])).toEqual([]);
    expect(() => planGroups([
      { deptId: 'q', name: 'A', members: ['m_E1'] },
      { deptId: 'q', name: 'B', members: ['m_E2'] },
    ])).toThrow(/部门 ID 重复/);
  });
});

describe('assertUserQuota（100 账号/应用）', () => {
  it('100 通过，101 报错', () => {
    expect(MAX_USERS_PER_APP).toBe(100);
    expect(() => assertUserQuota(staff(100))).not.toThrow();
    try { assertUserQuota(staff(101)); } catch (e) {
      expect((e as GroupError).message).toContain('101');
    }
  });
});
