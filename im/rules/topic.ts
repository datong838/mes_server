import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * Q3-topic-binding
 * 模块 I-RULE / 域 im
 *
 * 职责：把归一后的 entry_event（来自 T-Q1-entry-adapter）中的 topic 信息
 * 绑定/校验成 AgentTask.origin 所需的 topic 字段（来自 T-Z2-task-domain）。
 * 只做规则判定与归一，不创建任务。
 */

/** 归一后的入口事件（与 T-Q1-entry-adapter 的 toEntryEvent 输出对齐） */
export interface EntryEvent {
  channel: string;
  chat: string;
  topic?: string | null;
  message: string;
  actor: string;
  raw?: unknown;
}

/** AgentTask.origin 中 topic 相关部分（与 T-Z2-task-domain 对齐） */
export interface TopicBinding {
  channel: string;
  chat: string;
  topic: string;
  message: string;
  actor: string;
}

/** 规则配置（来自 topic.json） */
export interface TopicRuleConfig {
  version: string;
  /** 允许的 channel 列表 */
  allowedChannels: string[];
  /** topic 最大长度 */
  maxTopicLength: number;
  /** topic 允许的字符正则（字符串形式） */
  topicPattern: string;
  /** 当 topic 缺失时是否回退到默认 topic */
  fallbackTopic: string | null;
  /** 是否要求 topic 必填 */
  requireTopic: boolean;
}

/** 统一错误码 */
export type TopicErrorCode =
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_CHANNEL'
  | 'TOPIC_MISSING'
  | 'TOPIC_TOO_LONG'
  | 'TOPIC_INVALID_CHARS';

export class TopicBindingError extends Error {
  readonly code: TopicErrorCode;
  constructor(code: TopicErrorCode, message: string) {
    super(message);
    this.name = 'TopicBindingError';
    this.code = code;
  }
}

const CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), 'topic.json');

let cachedConfig: TopicRuleConfig | null = null;

/** 加载并校验规则配置 */
export function loadTopicConfig(path: string = CONFIG_PATH): TopicRuleConfig {
  if (cachedConfig && path === CONFIG_PATH) {
    return cachedConfig;
  }
  const raw = readFileSync(path, 'utf8');
  const parsed = JSON.parse(raw) as Partial<TopicRuleConfig>;
  const config = validateConfig(parsed);
  if (path === CONFIG_PATH) {
    cachedConfig = config;
  }
  return config;
}

function validateConfig(input: Partial<TopicRuleConfig>): TopicRuleConfig {
  if (typeof input.version !== 'string' || input.version.length === 0) {
    throw new TopicBindingError('INVALID_INPUT', 'config.version must be a non-empty string');
  }
  if (!Array.isArray(input.allowedChannels) || input.allowedChannels.length === 0) {
    throw new TopicBindingError('INVALID_INPUT', 'config.allowedChannels must be a non-empty array');
  }
  for (const c of input.allowedChannels) {
    if (typeof c !== 'string' || c.length === 0) {
      throw new TopicBindingError('INVALID_INPUT', 'config.allowedChannels entries must be non-empty strings');
    }
  }
  if (typeof input.maxTopicLength !== 'number' || !Number.isInteger(input.maxTopicLength) || input.maxTopicLength <= 0) {
    throw new TopicBindingError('INVALID_INPUT', 'config.maxTopicLength must be a positive integer');
  }
  if (typeof input.topicPattern !== 'string' || input.topicPattern.length === 0) {
    throw new TopicBindingError('INVALID_INPUT', 'config.topicPattern must be a non-empty string');
  }
  try {
    // 提前编译，非法正则直接报错
    new RegExp(input.topicPattern);
  } catch {
    throw new TopicBindingError('INVALID_INPUT', 'config.topicPattern is not a valid RegExp');
  }
  if (input.fallbackTopic !== null && typeof input.fallbackTopic !== 'string') {
    throw new TopicBindingError('INVALID_INPUT', 'config.fallbackTopic must be string or null');
  }
  if (typeof input.requireTopic !== 'boolean') {
    throw new TopicBindingError('INVALID_INPUT', 'config.requireTopic must be boolean');
  }
  return {
    version: input.version,
    allowedChannels: [...input.allowedChannels],
    maxTopicLength: input.maxTopicLength,
    topicPattern: input.topicPattern,
    fallbackTopic: input.fallbackTopic,
    requireTopic: input.requireTopic,
  };
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TopicBindingError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * 校验 entry_event 入参（handler 层职责）。
 */
export function validateEntryEvent(raw: unknown): EntryEvent {
  if (typeof raw !== 'object' || raw === null) {
    throw new TopicBindingError('INVALID_INPUT', 'entry_event must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const channel = assertNonEmptyString(obj.channel, 'channel');
  const chat = assertNonEmptyString(obj.chat, 'chat');
  const message = assertNonEmptyString(obj.message, 'message');
  const actor = assertNonEmptyString(obj.actor, 'actor');
  let topic: string | null = null;
  if (obj.topic !== undefined && obj.topic !== null) {
    if (typeof obj.topic !== 'string') {
      throw new TopicBindingError('INVALID_INPUT', 'topic must be a string when provided');
    }
    topic = obj.topic;
  }
  return { channel, chat, topic, message, actor, raw: obj.raw };
}

/**
 * 核心业务：把 entry_event 绑定成 TopicBinding（service 层职责）。
 * 幂等：相同输入永远得到相同输出，不产生副作用。
 */
export function bindTopic(event: EntryEvent, config: TopicRuleConfig = loadTopicConfig()): TopicBinding {
  if (!config.allowedChannels.includes(event.channel)) {
    throw new TopicBindingError('UNSUPPORTED_CHANNEL', `channel '${event.channel}' is not supported`);
  }

  let topic = event.topic ?? null;
  if (topic === null || topic.trim().length === 0) {
    if (config.requireTopic) {
      throw new TopicBindingError('TOPIC_MISSING', 'topic is required');
    }
    if (config.fallbackTopic === null) {
      throw new TopicBindingError('TOPIC_MISSING', 'topic is missing and no fallback configured');
    }
    topic = config.fallbackTopic;
  }

  const normalized = topic.trim();
  if (normalized.length > config.maxTopicLength) {
    throw new TopicBindingError(
      'TOPIC_TOO_LONG',
      `topic length ${normalized.length} exceeds max ${config.maxTopicLength}`,
    );
  }
  const pattern = new RegExp(config.topicPattern);
  if (!pattern.test(normalized)) {
    throw new TopicBindingError('TOPIC_INVALID_CHARS', `topic '${normalized}' does not match pattern`);
  }

  return {
    channel: event.channel,
    chat: event.chat,
    topic: normalized,
    message: event.message,
    actor: event.actor,
  };
}

/**
 * handler 层：入参校验 + 编排，返回统一结果。
 */
export type TopicBindingResult =
  | { ok: true; binding: TopicBinding }
  | { ok: false; code: TopicErrorCode; message: string };

export function handleTopicBinding(raw: unknown, config?: TopicRuleConfig): TopicBindingResult {
  try {
    const event = validateEntryEvent(raw);
    const binding = bindTopic(event, config ?? loadTopicConfig());
    return { ok: true, binding };
  } catch (err) {
    if (err instanceof TopicBindingError) {
      return { ok: false, code: err.code, message: err.message };
    }
    return { ok: false, code: 'INVALID_INPUT', message: err instanceof Error ? err.message : 'unknown error' };
  }
}
