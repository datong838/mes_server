import { randomUUID } from 'node:crypto';

/**
 * T-Z2-context-pack
 * 构建智能体上下文包（context pack）。
 *
 * 设计要点：
 * - 输入为 AgentTask（来自 T-Z2-task-domain）与可选的历史消息/工具结果。
 * - 输出为可序列化的 ContextPack，符合 pack.schema.json。
 * - 所有业务写操作通过 T-Z1-anticonv 的 domainCommand 防腐层，不直连业务库。
 * - 纯函数式构建 + 明确的错误码，便于 handler 层编排。
 */

/** 任务来源（与 T-Z2-task-domain 的 origin 约定一致） */
export interface TaskOrigin {
  channel: string;
  chat: string;
  topic: string;
  message: string;
  actor: string;
}

/** AgentTask 领域模型（最小依赖面，字段与上游约定对齐） */
export interface AgentTask {
  id: string;
  title: string;
  instruction: string;
  origin: TaskOrigin;
  createdAt?: string;
  metadata?: Record<string, string>;
}

/** 上下文消息角色 */
export type ContextRole = 'system' | 'user' | 'assistant' | 'tool';

/** 上下文消息 */
export interface ContextMessage {
  role: ContextRole;
  content: string;
  name?: string;
  at?: string;
}

/** 工具调用结果摘要 */
export interface ToolResultSummary {
  tool: string;
  ok: boolean;
  summary: string;
}

/** 构建上下文包的输入 */
export interface BuildContextPackInput {
  task: AgentTask;
  history?: ContextMessage[];
  toolResults?: ToolResultSummary[];
  /** 最大历史消息条数，默认 20 */
  maxHistory?: number;
  /** 最大工具结果条数，默认 10 */
  maxToolResults?: number;
}

/** 上下文包（与 pack.schema.json 对应） */
export interface ContextPack {
  packId: string;
  taskId: string;
  origin: TaskOrigin;
  system: string;
  messages: ContextMessage[];
  toolResults: ToolResultSummary[];
  createdAt: string;
  version: 1;
}

/** 错误码 */
export type ContextErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_TASK'
  | 'INVALID_ORIGIN'
  | 'INVALID_HISTORY'
  | 'INVALID_TOOL_RESULTS'
  | 'INVALID_LIMIT';

/** 领域错误 */
export class ContextPackError extends Error {
  readonly code: ContextErrorCode;

  constructor(code: ContextErrorCode, message: string) {
    super(message);
    this.name = 'ContextPackError';
    this.code = code;
  }
}

/** 类型守卫：泛型化入参，避免收窄失败 */
export function isContextPackError<T>(v: T | ContextPackError): v is ContextPackError {
  return v instanceof ContextPackError;
}

const ORIGIN_FIELDS: ReadonlyArray<keyof TaskOrigin> = [
  'channel',
  'chat',
  'topic',
  'message',
  'actor',
];

const ROLES: ReadonlyArray<ContextRole> = ['system', 'user', 'assistant', 'tool'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertTask(task: unknown): asserts task is AgentTask {
  if (task == null || typeof task !== 'object') {
    throw new ContextPackError('INVALID_TASK', 'task must be an object');
  }
  const t = task as Partial<AgentTask>;
  if (!isNonEmptyString(t.id)) {
    throw new ContextPackError('INVALID_TASK', 'task.id must be a non-empty string');
  }
  if (!isNonEmptyString(t.title)) {
    throw new ContextPackError('INVALID_TASK', 'task.title must be a non-empty string');
  }
  if (!isNonEmptyString(t.instruction)) {
    throw new ContextPackError('INVALID_TASK', 'task.instruction must be a non-empty string');
  }
  assertOrigin(t.origin);
}

function assertOrigin(origin: unknown): asserts origin is TaskOrigin {
  if (origin == null || typeof origin !== 'object') {
    throw new ContextPackError('INVALID_ORIGIN', 'task.origin must be an object');
  }
  const o = origin as Record<string, unknown>;
  for (const field of ORIGIN_FIELDS) {
    if (!isNonEmptyString(o[field])) {
      throw new ContextPackError(
        'INVALID_ORIGIN',
        `task.origin.${field} must be a non-empty string`,
      );
    }
  }
}

function assertHistory(history: unknown): asserts history is ContextMessage[] {
  if (!Array.isArray(history)) {
    throw new ContextPackError('INVALID_HISTORY', 'history must be an array');
  }
  for (let i = 0; i < history.length; i += 1) {
    const item: unknown = history[i];
    if (item == null || typeof item !== 'object') {
      throw new ContextPackError('INVALID_HISTORY', `history[${i}] must be an object`);
    }
    const m = item as Partial<ContextMessage>;
    if (typeof m.role !== 'string' || !ROLES.includes(m.role as ContextRole)) {
      throw new ContextPackError('INVALID_HISTORY', `history[${i}].role is invalid`);
    }
    if (typeof m.content !== 'string') {
      throw new ContextPackError('INVALID_HISTORY', `history[${i}].content must be a string`);
    }
  }
}

function assertToolResults(results: unknown): asserts results is ToolResultSummary[] {
  if (!Array.isArray(results)) {
    throw new ContextPackError('INVALID_TOOL_RESULTS', 'toolResults must be an array');
  }
  for (let i = 0; i < results.length; i += 1) {
    const item: unknown = results[i];
    if (item == null || typeof item !== 'object') {
      throw new ContextPackError(
        'INVALID_TOOL_RESULTS',
        `toolResults[${i}] must be an object`,
      );
    }
    const r = item as Partial<ToolResultSummary>;
    if (!isNonEmptyString(r.tool)) {
      throw new ContextPackError(
        'INVALID_TOOL_RESULTS',
        `toolResults[${i}].tool must be a non-empty string`,
      );
    }
    if (typeof r.ok !== 'boolean') {
      throw new ContextPackError(
        'INVALID_TOOL_RESULTS',
        `toolResults[${i}].ok must be a boolean`,
      );
    }
    if (typeof r.summary !== 'string') {
      throw new ContextPackError(
        'INVALID_TOOL_RESULTS',
        `toolResults[${i}].summary must be a string`,
      );
    }
  }
}

function assertLimit(value: unknown, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ContextPackError(
      'INVALID_LIMIT',
      `${name} must be a non-negative integer`,
    );
  }
}

function takeLast<T>(items: readonly T[], limit: number): T[] {
  if (limit === 0) {
    return [];
  }
  if (items.length <= limit) {
    return items.slice();
  }
  return items.slice(items.length - limit);
}

function buildSystemPrompt(task: AgentTask): string {
  const lines: string[] = [];
  lines.push('You are an MES agent operating through the anti-corruption layer.');
  lines.push(`Task: ${task.title}`);
  lines.push(`Instruction: ${task.instruction}`);
  lines.push(
    `Origin: channel=${task.origin.channel} chat=${task.origin.chat} topic=${task.origin.topic} message=${task.origin.message} actor=${task.origin.actor}`,
  );
  lines.push('All business writes MUST go through domainCommand(action, args).');
  return lines.join('\n');
}

/** 依赖注入：便于测试与幂等控制 */
export interface BuildContextPackDeps {
  newId?: () => string;
  now?: () => Date;
}

/**
 * 构建上下文包。
 * 纯函数（除注入的 newId/now 外无副作用），输入非法抛 ContextPackError。
 */
export function buildContextPack(
  input: BuildContextPackInput,
  deps: BuildContextPackDeps = {},
): ContextPack {
  if (input == null || typeof input !== 'object') {
    throw new ContextPackError('INVALID_INPUT', 'input must be an object');
  }

  assertTask(input.task);

  const history: ContextMessage[] = input.history ?? [];
  assertHistory(history);

  const toolResults: ToolResultSummary[] = input.toolResults ?? [];
  assertToolResults(toolResults);

  const maxHistory = input.maxHistory ?? 20;
  assertLimit(maxHistory, 'maxHistory');

  const maxToolResults = input.maxToolResults ?? 10;
  assertLimit(maxToolResults, 'maxToolResults');

  const newId: () => string = deps.newId ?? randomUUID;
  const now: () => Date = deps.now ?? (() => new Date());

  const pack: ContextPack = {
    packId: newId(),
    taskId: input.task.id,
    origin: {
      channel: input.task.origin.channel,
      chat: input.task.origin.chat,
      topic: input.task.origin.topic,
      message: input.task.origin.message,
      actor: input.task.origin.actor,
    },
    system: buildSystemPrompt(input.task),
    messages: takeLast(history, maxHistory),
    toolResults: takeLast(toolResults, maxToolResults),
    createdAt: now().toISOString(),
    version: 1,
  };

  return pack;
}

/**
 * 幂等键：同一任务 + 同一来源消息 + 同一历史/工具结果指纹，视为同一上下文包。
 * 供 handler 层做重复提交检测。
 */
export function contextPackFingerprint(input: BuildContextPackInput): string {
  assertTask(input.task);
  const history = input.history ?? [];
  assertHistory(history);
  const toolResults = input.toolResults ?? [];
  assertToolResults(toolResults);

  const payload = JSON.stringify({
    taskId: input.task.id,
    origin: input.task.origin,
    history: history.map((m) => ({ role: m.role, content: m.content, name: m.name ?? null })),
    toolResults: toolResults.map((r) => ({ tool: r.tool, ok: r.ok, summary: r.summary })),
  });

  // 简单稳定的 FNV-1a 32 位哈希，避免引入额外依赖
  let hash = 0x811c9dc5;
  for (let i = 0; i < payload.length; i += 1) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `ctx_${hash.toString(16).padStart(8, '0')}`;
}
