/**
 * group/model.ts —— T-Q1-group-model：群模型（体验版硬边界 20 人/群，按部门分群）。
 *
 * 拍板前提（01 设计 §1.1 第 2 条、§3.1）：
 *   · 体验版单群上限 20 人，不可延长 → **按部门建群**，绝不建全员大群；
 *   · 一个群只属于一个部门（跨部门沟通走 MES 的协作任务，不靠拉群）；
 *   · 部门超 20 人时按序拆成 `<部门>-1/-2`，每群仍 ≤ 20。
 *
 * 纯函数，无 IO；群 ID 由调用方决定落地形式（本模块只产出确定性计划）。
 */
import { IDENTIFIER_RULES } from '../auth/usersig.js';

export const MAX_MEMBERS_PER_GROUP = 20;
export const MAX_USERS_PER_APP = 100;
export const MESSAGE_ROAMING_DAYS = 7;

export class GroupError extends Error {
  readonly code: 'EMPTY_GROUP' | 'TOO_MANY_MEMBERS' | 'DUPLICATE_MEMBER' | 'INVALID_IDENTIFIER' | 'CROSS_DEPT';

  constructor(code: GroupError['code'], message: string) {
    super(message);
    this.name = 'GroupError';
    this.code = code;
  }
}

export interface Department {
  deptId: string;
  name: string;
  /** IM 账号（m_/agent_ 前缀） */
  members: string[];
}

export interface GroupPlan {
  /** 稳定群 ID：`im_<deptId>_<n>`；同一部门重组时序号可复用 */
  groupId: string;
  name: string;
  deptId: string;
  members: string[];
  /** 该群携带的工号（便于对账） */
  size: number;
}

/** 成员校验：空群、超限、重复、账号格式。 */
export function validateMembers(members: string[]): void {
  if (!Array.isArray(members) || members.length === 0) {
    throw new GroupError('EMPTY_GROUP', '群成员不能为空');
  }
  if (members.length > MAX_MEMBERS_PER_GROUP) {
    throw new GroupError(
      'TOO_MANY_MEMBERS',
      `群成员 ${members.length} 人超过体验版上限 ${MAX_MEMBERS_PER_GROUP} 人（须按部门拆分）`,
    );
  }
  const seen = new Set<string>();
  for (const m of members) {
    if (typeof m !== 'string' || !IDENTIFIER_RULES.pattern.test(m)) {
      throw new GroupError('INVALID_IDENTIFIER', `非法 IM 账号：${String(m)}`);
    }
    if (seen.has(m)) throw new GroupError('DUPLICATE_MEMBER', `成员重复：${m}`);
    seen.add(m);
  }
}

/**
 * 按部门生成群计划：单部门 ≤20 原地一群，>20 按序切片。
 * 不合并部门 —— 跨部门同群一律拒绝（CROSS_DEPT）。
 */
export function planGroups(departments: Department[]): GroupPlan[] {
  const plans: GroupPlan[] = [];
  const deptIds = new Set<string>();
  for (const d of departments) {
    if (deptIds.has(d.deptId)) {
      throw new GroupError('CROSS_DEPT', `部门 ID 重复：${d.deptId}`);
    }
    deptIds.add(d.deptId);
    if (d.members.length === 0) continue;

    const chunks: string[][] = [];
    for (let i = 0; i < d.members.length; i += MAX_MEMBERS_PER_GROUP) {
      chunks.push(d.members.slice(i, i + MAX_MEMBERS_PER_GROUP));
    }
    chunks.forEach((members, idx) => {
      validateMembers(members);
      const suffix = chunks.length > 1 ? `-${idx + 1}` : '';
      plans.push({
        groupId: `im_${d.deptId}${suffix ? `_${idx + 1}` : ''}`,
        name: `${d.name}${suffix ? `（${idx + 1}）` : ''}`,
        deptId: d.deptId,
        members,
        size: members.length,
      });
    });
  }
  return plans;
}

/** 账号总量守门（体验版 100 用户/应用）；离职删号后才释放名额。 */
export function assertUserQuota(activeIdentifiers: string[]): void {
  if (activeIdentifiers.length > MAX_USERS_PER_APP) {
    throw new GroupError(
      'TOO_MANY_MEMBERS',
      `累计账号 ${activeIdentifiers.length} 超过体验版上限 ${MAX_USERS_PER_APP}（须删离职号释放名额）`,
    );
  }
}
