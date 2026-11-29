/**
 * agents/guard.ts —— T-Q1-agent-account：智能体账号守门（一岗一号、禁共用、禁冒用、离岗冻结）。
 *
 * 为什么需要守门而不只靠清单：账号清单是数据，规则要能在**发消息/建群前**被调用，
 * 否则"共用账号""冒充员工"只能靠事后查日志发现。
 *
 * 四条规则（01 设计 §2.1–§2.4）：
 *   1. 一岗一号：一个 identifier 只能绑定一个岗位；
 *   2. 禁共用：同一岗位不允许出现两个 enabled 账号（除显式轮换期，须 state=rotating）；
 *   3. 禁冒用：智能体只能用 `agent_` 前缀账号发言，不得使用/借用 `m_` 账号；
 *   4. 离岗冻结：status=disabled 的账号不能发消息、不能被拉进新群，但保留记录。
 */
import { IDENTIFIER_RULES } from '../auth/usersig.js';

export class AgentAccountError extends Error {
  readonly code:
    | 'INVALID_IDENTIFIER'
    | 'NOT_AN_AGENT'
    | 'IMPERSONATION'
    | 'ACCOUNT_DISABLED'
    | 'DUPLICATE_POSITION'
    | 'UNKNOWN_ACCOUNT';

  constructor(code: AgentAccountError['code'], message: string) {
    super(message);
    this.name = 'AgentAccountError';
    this.code = code;
  }
}

export type AgentStatus = 'enabled' | 'disabled' | 'rotating';

export interface AgentAccount {
  identifier: string;
  displayName: string;
  ownerDept: string;
  capabilities: string[];
  status: AgentStatus;
  boundAt: string;
}

export interface AgentRegistry {
  prefix: string;
  accounts: AgentAccount[];
}

/** 载入并做静态校验（清单本身不合法就直接失败，不带病运行）。 */
export function loadAgentRegistry(raw: unknown): AgentRegistry {
  const r = raw as Partial<AgentRegistry> | undefined;
  if (!r || !Array.isArray(r.accounts)) {
    throw new AgentAccountError('INVALID_IDENTIFIER', '账号清单缺少 accounts[]');
  }
  const seen = new Set<string>();
  for (const a of r.accounts) {
    if (!IDENTIFIER_RULES.pattern.test(a.identifier)) {
      throw new AgentAccountError('INVALID_IDENTIFIER', `账号格式非法：${String(a.identifier)}`);
    }
    if (!a.identifier.startsWith('agent_')) {
      throw new AgentAccountError('NOT_AN_AGENT', `智能体账号必须以 agent_ 开头：${a.identifier}`);
    }
    if (seen.has(a.identifier)) {
      throw new AgentAccountError('DUPLICATE_POSITION', `账号重复：${a.identifier}`);
    }
    seen.add(a.identifier);
  }
  // 一岗一号：同部门同 displayName 只能有一个 enabled（rotating 视为轮换期豁免）
  const pos = new Map<string, string>();
  for (const a of r.accounts) {
    if (a.status !== 'enabled') continue;
    const key = `${a.ownerDept}::${a.displayName}`;
    const prev = pos.get(key);
    if (prev !== undefined) {
      throw new AgentAccountError(
        'DUPLICATE_POSITION',
        `岗位「${a.ownerDept}/${a.displayName}」有两个启用账号：${prev} 与 ${a.identifier}`,
      );
    }
    pos.set(key, a.identifier);
  }
  return { prefix: r.prefix ?? 'agent_', accounts: r.accounts };
}

/** 发消息前守门：账号必须存在、启用、且确实是 agent（不许冒用员工号）。 */
export function assertCanSpeak(reg: AgentRegistry, identifier: string, opts: { onBehalfOf?: string } = {}): AgentAccount {
  if (opts.onBehalfOf !== undefined) {
    throw new AgentAccountError('IMPERSONATION', `智能体不得代他人发言：${opts.onBehalfOf}`);
  }
  if (!identifier.startsWith('agent_')) {
    throw new AgentAccountError(
      identifier.startsWith(IDENTIFIER_RULES.staffPrefix) ? 'IMPERSONATION' : 'NOT_AN_AGENT',
      `非智能体账号不得以智能体身份发言：${identifier}`,
    );
  }
  const acc = reg.accounts.find((a) => a.identifier === identifier);
  if (acc === undefined) throw new AgentAccountError('UNKNOWN_ACCOUNT', `账号未登记：${identifier}`);
  if (acc.status === 'disabled') {
    throw new AgentAccountError('ACCOUNT_DISABLED', `账号已冻结：${identifier}（离岗/撤岗）`);
  }
  return acc;
}

/** 建群/拉人前守门：被拉入的智能体账号必须是 enabled（rotating 允许过渡期）。 */
export function assertCanJoinGroup(reg: AgentRegistry, identifiers: string[]): void {
  for (const id of identifiers) {
    if (!id.startsWith('agent_')) continue; // 员工账号由 staff 模块管
    const acc = reg.accounts.find((a) => a.identifier === id);
    if (acc === undefined) throw new AgentAccountError('UNKNOWN_ACCOUNT', `账号未登记：${id}`);
    if (acc.status === 'disabled') throw new AgentAccountError('ACCOUNT_DISABLED', `账号已冻结，不能入群：${id}`);
  }
}

/** 离岗/撤岗：置 disabled（保留记录），返回需要 kick 下线的账号列表。 */
export function freezeAccount(reg: AgentRegistry, identifier: string): { registry: AgentRegistry; kick: string[] } {
  const idx = reg.accounts.findIndex((a) => a.identifier === identifier);
  if (idx < 0) throw new AgentAccountError('UNKNOWN_ACCOUNT', `账号未登记：${identifier}`);
  const accounts = reg.accounts.map((a, i) => (i === idx ? { ...a, status: 'disabled' as AgentStatus } : a));
  return { registry: { ...reg, accounts }, kick: [identifier] };
}
