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

/* ==================================================================== */
/* 账号注册表 + 授权守门（测试契约为准：parseRegistry / createGuard）      */
/* ==================================================================== */

/** 环境名（sandbox / production / 租户自定义） */
export interface RegistryEnvironment {
  sdkAppId: number;
  /** 密钥引用（不落真实值），如 `env:IM_SANDBOX_SECRET` */
  secretRef: string;
  endpoint: string;
  /** 环境是否隔离（沙盒与生产不共用账号与会话） */
  isolated: boolean;
}

/** 智能体账号（一岗一号） */
export interface RegistryAccount {
  agentId: string;
  displayName: string;
  role: string;
  /** 允许出现的环境白名单 */
  environments: string[];
  enabled: boolean;
  maxSessions: number;
}

export interface AccountsRegistry {
  version: number;
  module?: string;
  domain?: string;
  environments: Record<string, RegistryEnvironment>;
  defaultEnvironment: string;
  accounts: RegistryAccount[];
}

/** 密钥解析器：只在服务端内存里把 secretRef 换成真实密钥，返回值绝不外泄。 */
export interface SecretResolver {
  resolve(secretRef: string): string | undefined;
}

export type GuardErrorCode =
  | 'INVALID_INPUT'
  | 'UNKNOWN_AGENT'
  | 'AGENT_DISABLED'
  | 'ENV_NOT_ALLOWED'
  | 'SECRET_MISSING';

export interface AuthorizeInput {
  agentId: string;
  environment: string;
  /** 幂等键，最短 8 字符（过短无法区分请求） */
  requestId: string;
}

export interface AuthorizeOk {
  ok: true;
  sdkAppId: number;
  endpoint: string;
  secretRef: string;
  /** true 表示同一 requestId 的重放，未重新解析密钥 */
  idempotentReplay: boolean;
}

export interface AuthorizeFail {
  ok: false;
  code: GuardErrorCode;
  message: string;
}

export type AuthorizeResult = AuthorizeOk | AuthorizeFail;

/** 智能体账号 ID：agent-xxx / agent_xxx（两种写法都见过，统一放行） */
const AGENT_ID_PATTERN = /^agent[-_][a-z0-9][a-z0-9_-]*$/;
const MIN_REQUEST_ID_LENGTH = 8;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * 解析并校验账号注册表。静态不合法直接失败（不带病运行）。
 * 关键约束：同一注册表内各环境的 sdkAppId 必须互不相同（沙盒与生产绝不能共用应用）。
 */
export function parseRegistry(raw: unknown): AccountsRegistry {
  if (!isRecord(raw)) {
    throw new AgentAccountError('INVALID_IDENTIFIER', 'registry 必须是对象');
  }
  if (typeof raw.version !== 'number') {
    throw new AgentAccountError('INVALID_IDENTIFIER', 'registry.version 必须是数字');
  }
  const envRaw = raw.environments;
  if (!isRecord(envRaw) || Object.keys(envRaw).length === 0) {
    throw new AgentAccountError('INVALID_IDENTIFIER', 'registry.environments 必须是非空对象');
  }

  const environments: Record<string, RegistryEnvironment> = {};
  const seenAppIds = new Set<number>();
  for (const [name, value] of Object.entries(envRaw)) {
    if (!isRecord(value)) {
      throw new AgentAccountError('INVALID_IDENTIFIER', `环境 ${name} 必须是对象`);
    }
    const sdkAppId = value.sdkAppId;
    if (typeof sdkAppId !== 'number' || !Number.isInteger(sdkAppId) || sdkAppId <= 0) {
      throw new AgentAccountError('INVALID_IDENTIFIER', `环境 ${name} 的 sdkAppId 必须是正整数`);
    }
    if (seenAppIds.has(sdkAppId)) {
      throw new AgentAccountError(
        'INVALID_IDENTIFIER',
        `各环境必须使用 distinct sdkAppId（环境 ${name} 与其它环境重复：${sdkAppId}）`,
      );
    }
    seenAppIds.add(sdkAppId);

    if (!isNonEmptyString(value.secretRef)) {
      throw new AgentAccountError('INVALID_IDENTIFIER', `环境 ${name} 缺少 secretRef`);
    }
    if (!isNonEmptyString(value.endpoint)) {
      throw new AgentAccountError('INVALID_IDENTIFIER', `环境 ${name} 缺少 endpoint`);
    }
    environments[name] = {
      sdkAppId,
      secretRef: value.secretRef,
      endpoint: value.endpoint,
      isolated: value.isolated === true,
    };
  }

  const defaultEnvironment = raw.defaultEnvironment;
  if (!isNonEmptyString(defaultEnvironment) || environments[defaultEnvironment] === undefined) {
    throw new AgentAccountError('INVALID_IDENTIFIER', 'defaultEnvironment 必须是已声明的环境名');
  }

  if (!Array.isArray(raw.accounts)) {
    throw new AgentAccountError('INVALID_IDENTIFIER', 'registry.accounts 必须是数组');
  }
  const accounts: RegistryAccount[] = [];
  const seenAgentIds = new Set<string>();
  for (const item of raw.accounts) {
    if (!isRecord(item)) {
      throw new AgentAccountError('INVALID_IDENTIFIER', 'accounts[] 每项必须是对象');
    }
    if (!isNonEmptyString(item.agentId) || !AGENT_ID_PATTERN.test(item.agentId)) {
      throw new AgentAccountError('INVALID_IDENTIFIER', `agentId 非法：${String(item.agentId)}`);
    }
    if (seenAgentIds.has(item.agentId)) {
      throw new AgentAccountError('DUPLICATE_POSITION', `agentId 重复：${item.agentId}`);
    }
    seenAgentIds.add(item.agentId);

    const envs = item.environments;
    if (!Array.isArray(envs) || envs.some((e) => !isNonEmptyString(e))) {
      throw new AgentAccountError('INVALID_IDENTIFIER', `账号 ${item.agentId} 的 environments 必须是字符串数组`);
    }
    for (const e of envs) {
      if (environments[e] === undefined) {
        throw new AgentAccountError('INVALID_IDENTIFIER', `账号 ${item.agentId} 引用了未声明的环境 ${e}`);
      }
    }

    accounts.push({
      agentId: item.agentId,
      displayName: isNonEmptyString(item.displayName) ? item.displayName : item.agentId,
      role: isNonEmptyString(item.role) ? item.role : 'member',
      environments: envs as string[],
      enabled: item.enabled !== false,
      maxSessions: typeof item.maxSessions === 'number' && item.maxSessions > 0 ? item.maxSessions : 1,
    });
  }

  const result: AccountsRegistry = {
    version: raw.version,
    environments,
    defaultEnvironment,
    accounts,
  };
  if (isNonEmptyString(raw.module)) result.module = raw.module;
  if (isNonEmptyString(raw.domain)) result.domain = raw.domain;
  return result;
}

export interface GuardOptions {
  registry: AccountsRegistry;
  secrets: SecretResolver;
  now?: () => number;
}

/** 从账号清单（accounts.json）构造一份默认注册表，供无参构造时兜底。 */
function loadDefaultRegistry(): AccountsRegistry {
  // 延迟到调用时读取，避免模块加载期 IO；找不到清单时给空表（授权一律 UNKNOWN_AGENT）。
  let rawAccounts: unknown = [];
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const { dirname, join } = require('node:path') as typeof import('node:path');
    const { fileURLToPath } = require('node:url') as typeof import('node:url');
    const file = join(dirname(fileURLToPath(import.meta.url)), 'accounts.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { accounts?: unknown };
    rawAccounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
  } catch {
    rawAccounts = [];
  }

  const list = Array.isArray(rawAccounts) ? rawAccounts : [];
  const accounts: RegistryAccount[] = list
    .filter(isRecord)
    .filter((a) => isNonEmptyString(a.identifier))
    .map((a) => ({
      agentId: a.identifier as string,
      displayName: isNonEmptyString(a.displayName) ? a.displayName : (a.identifier as string),
      role: isNonEmptyString(a.ownerDept) ? a.ownerDept : 'member',
      environments: ['default'],
      enabled: a.status === 'enabled',
      maxSessions: 1,
    }));

  return {
    version: 1,
    environments: {
      default: {
        sdkAppId: Number(process.env.IM_SDKAPPID ?? 1600175729),
        secretRef: 'env:IM_SECRETKEY',
        endpoint: 'https://console.tim.qq.com',
        isolated: false,
      },
    },
    defaultEnvironment: 'default',
    accounts,
  };
}

/**
 * 授权守门：发消息/建群前调用，回答「这个智能体能不能在该环境用这个 App」。
 * 结果里只回 secretRef，不回密钥本身；同一 requestId 重放不重复解析密钥。
 */
export class AgentAccountGuard {
  private readonly registry: AccountsRegistry;
  private readonly secrets: SecretResolver;
  private readonly now: () => number;
  private readonly replays = new Map<string, AuthorizeOk>();

  constructor(options?: GuardOptions) {
    if (options === undefined) {
      this.registry = loadDefaultRegistry();
      this.secrets = { resolve: (ref) => (ref.startsWith('env:') ? process.env[ref.slice(4)] : undefined) };
      this.now = Date.now;
      return;
    }
    this.registry = options.registry;
    this.secrets = options.secrets;
    this.now = options.now ?? Date.now;
  }

  authorize(input: AuthorizeInput): AuthorizeResult {
    // 1. 入参
    if (!isRecord(input)) {
      return { ok: false, code: 'INVALID_INPUT', message: '入参必须是对象' };
    }
    const { agentId, environment, requestId } = input;
    if (!isNonEmptyString(agentId) || !AGENT_ID_PATTERN.test(agentId)) {
      return { ok: false, code: 'INVALID_INPUT', message: `agentId 非法：${String(agentId)}` };
    }
    if (!isNonEmptyString(environment) || this.registry.environments[environment] === undefined) {
      return { ok: false, code: 'INVALID_INPUT', message: `未知环境：${String(environment)}` };
    }
    if (!isNonEmptyString(requestId) || requestId.trim().length < MIN_REQUEST_ID_LENGTH) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: `requestId 至少 ${MIN_REQUEST_ID_LENGTH} 个字符`,
      };
    }

    // 2. 账号存在性与启用状态
    const account = this.registry.accounts.find((a) => a.agentId === agentId);
    if (account === undefined) {
      return { ok: false, code: 'UNKNOWN_AGENT', message: `账号未登记：${agentId}` };
    }
    if (!account.enabled) {
      return { ok: false, code: 'AGENT_DISABLED', message: `账号已停用：${agentId}` };
    }
    if (!account.environments.includes(environment)) {
      return {
        ok: false,
        code: 'ENV_NOT_ALLOWED',
        message: `账号 ${agentId} 不允许在环境 ${environment} 使用`,
      };
    }

    // 3. 幂等重放
    const cached = this.replays.get(requestId);
    if (cached !== undefined) {
      return { ...cached, idempotentReplay: true };
    }

    // 4. 密钥可得性（只看有没有，值不回传）
    const env = this.registry.environments[environment];
    if (env === undefined) {
      return { ok: false, code: 'INVALID_INPUT', message: `未知环境：${environment}` };
    }
    const secret = this.secrets.resolve(env.secretRef);
    if (secret === undefined || secret.length === 0) {
      return { ok: false, code: 'SECRET_MISSING', message: `环境 ${environment} 的密钥未就绪` };
    }

    const ok: AuthorizeOk = {
      ok: true,
      sdkAppId: env.sdkAppId,
      endpoint: env.endpoint,
      secretRef: env.secretRef,
      idempotentReplay: false,
    };
    this.replays.set(requestId, ok);
    return ok;
  }

  /**
   * 账号状态查询（send/api 用）：enabled → active，disabled → frozen。
   * 无注册表时读 accounts.json 兜底。
   */
  getAccount(input: { agentId: string }):
    | { ok: true; data: { agentId: string; status: 'active' | 'frozen' } }
    | { ok: false; code: 'UNKNOWN_AGENT' } {
    const agentId = typeof input?.agentId === 'string' ? input.agentId : '';
    const account = this.registry.accounts.find((a) => a.agentId === agentId);
    if (account === undefined) {
      return { ok: false, code: 'UNKNOWN_AGENT' };
    }
    return { ok: true, data: { agentId, status: account.enabled ? 'active' : 'frozen' } };
  }

  /** 测试/排障：当前时刻（毫秒），保留 now 注入位。 */
  nowMillis(): number {
    return this.now();
  }
}

export function createGuard(options: GuardOptions): AgentAccountGuard {
  return new AgentAccountGuard(options);
}
