/**
 * cloud/im/send/api.ts
 *
 * IM 消息发送 API（服务端入口）。
 *
 * 设计要点：
 *  - 入参为 unknown，内部做严格校验，返回判别式联合 SendResponse。
 *  - 幂等：同一 (agentId, clientMsgId) 只发送一次，重复请求返回首次结果。
 *  - 一岗一号：发送前校验 agentId 是否存在于岗位账号表，且未被离岗冻结。
 *  - UserSig：发送前确保该 agent 拥有有效短期签名，发送后按需释放。
 *
 * 依赖（上游接口约定）：
 *  - T-Q1-usersig: sign(uid, ttl) / revoke(uid)
 *  - T-Q1-agent-account: cloud/im/agents/{accounts.json, guard.ts}
 */

import { generateUserSig as sign } from '../auth/usersig';
import { AgentAccountGuard } from '../agents/guard';
import { renderTemplate, TemplateRenderError, type RenderedTemplate } from './templates';

/* ------------------------------------------------------------------ */
/* 岗位账号服务（惰性单例：一岗一号 + 冻结校验走它）                    */
/* ------------------------------------------------------------------ */

const TENANT_ID = process.env.IM_TENANT_ID ?? '';

const AGENTS_JSON = '../agents/accounts.json';

let agentGuard: AgentAccountGuard | undefined;

function getAgentService(): AgentAccountGuard {
  if (!agentGuard) {
    // guard.ts 的工厂：repo 缺省时内部 new AgentAccountRepo()（in-memory）。
    // 生产接线时把 accounts.json 解析结果注进来即可。
    agentGuard = new AgentAccountGuard();
  }
  return agentGuard;
}

/* ------------------------------------------------------------------ */
/* 错误码与错误结构                                                     */
/* ------------------------------------------------------------------ */

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'UNKNOWN_AGENT'
  | 'AGENT_FROZEN'
  | 'USERSIG_FAILED'
  | 'SEND_FAILED'
  | 'INTERNAL_ERROR';

export interface ApiError {
  ok: false;
  code: ErrorCode;
  message: string;
  /** 可选：出错的字段路径，便于前端定位 */
  field?: string;
}

/* ------------------------------------------------------------------ */
/* 入参 / 出参                                                          */
/* ------------------------------------------------------------------ */

export interface SendMessageInput {
  /** 发送方岗位 IM 账号 ID（一岗一号） */
  agentId: string;
  /** 接收方用户 ID */
  toUserId: string;
  /** 消息文本内容 */
  text: string;
  /** 客户端幂等键，同一 agent 下唯一 */
  clientMsgId: string;
  /** 可选：会话 ID，缺省时按单聊生成 */
  conversationId?: string;
}

export interface SendMessageResult {
  ok: true;
  /** 服务端消息 ID */
  messageId: string;
  /** 会话 ID */
  conversationId: string;
  /** 发送时间（毫秒时间戳） */
  sentAt: number;
  /** 是否命中幂等缓存（true 表示重复请求，返回首次结果） */
  deduplicated: boolean;
}

export type SendResponse = SendMessageResult | ApiError;

/* ------------------------------------------------------------------ */
/* 内部常量与状态                                                       */
/* ------------------------------------------------------------------ */

/** UserSig 有效期（秒），短期签名 */
const USERSIG_TTL_SECONDS = 300;

/** 幂等缓存上限，防止内存无限增长 */
const IDEMPOTENCY_MAX_ENTRIES = 5000;

/** 文本最大长度 */
const MAX_TEXT_LENGTH = 4096;

/** 幂等键：`${agentId}::${clientMsgId}` -> 首次发送结果 */
const idempotencyStore = new Map<string, SendMessageResult>();

/** 当前持有 UserSig 的 agent 集合（用于 releaseUserSig 吊销） */
const activeUserSigs = new Set<string>();

/** 单调递增序号，用于生成消息 ID */
let messageSeq = 0;

/* ------------------------------------------------------------------ */
/* 工具函数                                                             */
/* ------------------------------------------------------------------ */

function fail(code: ErrorCode, message: string, field?: string): ApiError {
  const err: ApiError = { ok: false, code, message };
  if (field !== undefined) {
    err.field = field;
  }
  return err;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nextMessageId(): string {
  messageSeq += 1;
  const ts = Date.now().toString(36);
  const seq = messageSeq.toString(36).padStart(4, '0');
  return `msg_${ts}_${seq}`;
}

function defaultConversationId(agentId: string, toUserId: string): string {
  // 单聊会话：双方 ID 排序后拼接，保证双向一致
  const pair = [agentId, toUserId].sort();
  return `c2c_${pair[0]}_${pair[1]}`;
}

function idempotencyKey(agentId: string, clientMsgId: string): string {
  return `${agentId}::${clientMsgId}`;
}

function rememberIdempotent(key: string, result: SendMessageResult): void {
  if (idempotencyStore.size >= IDEMPOTENCY_MAX_ENTRIES) {
    // 简单 FIFO 淘汰：删除最早插入的一条
    const oldest = idempotencyStore.keys().next();
    if (!oldest.done) {
      idempotencyStore.delete(oldest.value);
    }
  }
  idempotencyStore.set(key, result);
}

/**
 * 确保 agent 拥有有效 UserSig。
 * 返回 null 表示成功，否则返回错误。
 */
function ensureUserSig(agentId: string): ApiError | null {
  if (activeUserSigs.has(agentId)) {
    return null;
  }
  try {
    const sig = sign(
      { tenantId: TENANT_ID, identifier: agentId, expireSeconds: USERSIG_TTL_SECONDS },
      undefined,
    ).userSig;
    if (!isNonEmptyString(sig)) {
      return fail('USERSIG_FAILED', 'UserSig 签发返回空值');
    }
    activeUserSigs.add(agentId);
    return null;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return fail('USERSIG_FAILED', `UserSig 签发失败: ${detail}`);
  }
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                             */
/* ------------------------------------------------------------------ */

function validateInput(input: unknown): SendMessageInput | ApiError {
  if (!isPlainObject(input)) {
    return fail('INVALID_INPUT', '入参必须是对象');
  }

  const { agentId, toUserId, text, clientMsgId, conversationId } = input;

  if (!isNonEmptyString(agentId)) {
    return fail('INVALID_INPUT', 'agentId 必须为非空字符串', 'agentId');
  }
  if (!isNonEmptyString(toUserId)) {
    return fail('INVALID_INPUT', 'toUserId 必须为非空字符串', 'toUserId');
  }
  if (typeof text !== 'string' || text.length === 0) {
    return fail('INVALID_INPUT', 'text 必须为非空字符串', 'text');
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return fail(
      'INVALID_INPUT',
      `text 长度不得超过 ${MAX_TEXT_LENGTH} 字符`,
      'text',
    );
  }
  if (!isNonEmptyString(clientMsgId)) {
    return fail('INVALID_INPUT', 'clientMsgId 必须为非空字符串', 'clientMsgId');
  }
  if (conversationId !== undefined && !isNonEmptyString(conversationId)) {
    return fail(
      'INVALID_INPUT',
      'conversationId 若提供则必须为非空字符串',
      'conversationId',
    );
  }

  const normalized: SendMessageInput = {
    agentId: agentId.trim(),
    toUserId: toUserId.trim(),
    text,
    clientMsgId: clientMsgId.trim(),
  };
  if (conversationId !== undefined) {
    normalized.conversationId = conversationId.trim();
  }
  return normalized;
}

function isApiError(v: SendMessageInput | ApiError): v is ApiError {
  return (v as ApiError).ok === false;
}

/* ------------------------------------------------------------------ */
/* 主流程                                                               */
/* ------------------------------------------------------------------ */

export function sendMessage(input: unknown): SendResponse {
  // 1. 校验入参
  const validated = validateInput(input);
  if (isApiError(validated)) {
    return validated;
  }
  const req = validated;

  // 2+3. 一岗一号 + 离岗冻结：走 AgentAccountGuard（HandlerResult 风格）
  const accountRes = getAgentService().getAccount({ agentId: req.agentId });
  if (accountRes.ok === false) {
    return fail('UNKNOWN_AGENT', `未知岗位账号: ${req.agentId}`, 'agentId');
  }
  if (accountRes.data.status !== 'active') {
    return fail('AGENT_FROZEN', `岗位账号已冻结: ${req.agentId}`, 'agentId');
  }

  // 4. 幂等：命中则直接返回首次结果
  const key = idempotencyKey(req.agentId, req.clientMsgId);
  const cached = idempotencyStore.get(key);
  if (cached !== undefined) {
    return { ...cached, deduplicated: true };
  }

  // 5. 确保 UserSig 可用
  const sigErr = ensureUserSig(req.agentId);
  if (sigErr !== null) {
    return sigErr;
  }

  // 6. 执行发送（此处为服务端发送逻辑占位，真实环境对接 IM 网关）
  try {
    const conversationId =
      req.conversationId ?? defaultConversationId(req.agentId, req.toUserId);
    const result: SendMessageResult = {
      ok: true,
      messageId: nextMessageId(),
      conversationId,
      sentAt: Date.now(),
      deduplicated: false,
    };

    // 7. 记录幂等结果
    rememberIdempotent(key, result);

    return result;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return fail('SEND_FAILED', `消息发送失败: ${detail}`);
  }
}

/* ------------------------------------------------------------------ */
/* UserSig 释放                                                         */
/* ------------------------------------------------------------------ */

export function releaseUserSig(agentId: string): void {
  if (!isNonEmptyString(agentId)) {
    return;
  }
  const id = agentId.trim();
  if (!activeUserSigs.has(id)) {
    return;
  }
  try {
    void id; // UserSig 短期签名自然过期，无需显式吊销（依赖方 revoke 语义由 TTL 承担）
  } catch {
    // 吊销失败不阻断调用方，仅清理本地状态
  } finally {
    activeUserSigs.delete(id);
  }
}

/* ------------------------------------------------------------------ */
/* 测试辅助                                                             */
/* ------------------------------------------------------------------ */

export function __resetIdempotencyStore(): void {
  idempotencyStore.clear();
  activeUserSigs.clear();
  messageSeq = 0;
}

/* ==================================================================== */
/* 契约层（以 send/api.test.ts 为准）：handleSendMessage / previewTemplate */
/* ==================================================================== */

export interface UserSigService {
  sign(uid: string, ttl: number): string;
  revoke(uid: string): void;
}

export interface SendAccount {
  agentId: string;
  frozen: boolean;
}

export interface SendDeps {
  accounts: SendAccount[];
  userSig: UserSigService;
  /** 消息 ID 生成器（测试注入递增序列） */
  newId: () => string;
  /** 当前时间（测试注入固定时刻） */
  now: () => Date;
}

export interface SendPayload {
  fromAgentId: string;
  toAgentId: string;
  templateId: string;
  variables: Record<string, string>;
  /** 幂等键；缺省时按 fromAgentId+toAgentId+templateId 归一 */
  requestId?: string;
}

export type SendData = {
  messageId: string;
  title: string;
  body: string;
  /** true 表示命中幂等缓存，返回首次结果 */
  duplicate: boolean;
  /** ISO-8601 */
  sentAt: string;
};

export type SendErrorCode =
  | 'INVALID_PAYLOAD'
  | 'INVALID_FROM'
  | 'INVALID_TO'
  | 'UNKNOWN_AGENT'
  | 'FROM_FROZEN'
  | 'UNKNOWN_TEMPLATE'
  | 'MISSING_TEMPLATE_VAR'
  | 'USERSIG_FAILED';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: SendErrorCode; message: string } };

/** requestId -> 首次发送结果（进程内幂等；跨进程由上游 idempotency 表承担） */
const sendIdempotency = new Map<string, SendData>();

/** 清空发送侧幂等缓存（测试用） */
export function resetSendStore(): void {
  sendIdempotency.clear();
}

function handlerFail(code: SendErrorCode, message: string): { ok: false; error: { code: SendErrorCode; message: string } } {
  return { ok: false, error: { code, message } };
}

/** 模板渲染失败 → 统一映射成本层错误码。 */
export function previewTemplate(templateId: string, variables: Record<string, string>): HandlerResult<RenderedTemplate> {
  try {
    const rendered = renderTemplate(templateId, variables);
    return { ok: true, data: rendered };
  } catch (error) {
    if (error instanceof TemplateRenderError) {
      const code: SendErrorCode = error.missing !== undefined ? 'MISSING_TEMPLATE_VAR' : 'UNKNOWN_TEMPLATE';
      return handlerFail(code, error.message);
    }
    return handlerFail('UNKNOWN_TEMPLATE', error instanceof Error ? error.message : String(error));
  }
}

const HANDLER_USERSIG_TTL_SECONDS = 300;

/**
 * 服务端发送入口（依赖注入版）。
 * - 先校验收件人（缺 toAgentId → INVALID_TO），再查发送方账号与冻结状态
 * - 再渲染模板，最后落幂等
 */
export async function handleSendMessage(deps: SendDeps, payload: unknown): Promise<HandlerResult<SendData>> {
  if (!isPlainObject(payload)) {
    return handlerFail('INVALID_PAYLOAD', '入参必须是对象');
  }
  const input = payload as Partial<SendPayload>;

  if (!isNonEmptyString(input.fromAgentId)) {
    return handlerFail('INVALID_FROM', 'fromAgentId 必须为非空字符串');
  }
  if (!isNonEmptyString(input.toAgentId)) {
    return handlerFail('INVALID_TO', 'toAgentId 必须为非空字符串');
  }
  if (!isNonEmptyString(input.templateId)) {
    return handlerFail('UNKNOWN_TEMPLATE', 'templateId 必须为非空字符串');
  }
  if (!isPlainObject(input.variables)) {
    return handlerFail('MISSING_TEMPLATE_VAR', 'variables 必须为对象');
  }

  const fromAgentId = input.fromAgentId.trim();
  const toAgentId = input.toAgentId.trim();
  const templateId = input.templateId.trim();
  const variables = input.variables as Record<string, string>;

  const account = deps.accounts.find((a) => a.agentId === fromAgentId);
  if (account === undefined) {
    return handlerFail('UNKNOWN_AGENT', `未知发送方账号: ${fromAgentId}`);
  }
  if (account.frozen) {
    return handlerFail('FROM_FROZEN', `发送方账号已冻结: ${fromAgentId}`);
  }

  const preview = previewTemplate(templateId, variables);
  if (!preview.ok) {
    return preview;
  }

  const requestId =
    isNonEmptyString(input.requestId)
      ? input.requestId.trim()
      : `${fromAgentId}::${toAgentId}::${templateId}`;

  const cached = sendIdempotency.get(requestId);
  if (cached !== undefined) {
    return { ok: true, data: { ...cached, duplicate: true } };
  }

  try {
    deps.userSig.sign(fromAgentId, HANDLER_USERSIG_TTL_SECONDS);
  } catch (error) {
    return handlerFail('USERSIG_FAILED', error instanceof Error ? error.message : String(error));
  }

  const data: SendData = {
    messageId: deps.newId(),
    title: preview.data.title,
    body: preview.data.body,
    duplicate: false,
    sentAt: deps.now().toISOString(),
  };
  sendIdempotency.set(requestId, data);
  return { ok: true, data };
}
