import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * T-Q1-entry-adapter
 * 入口适配层：把上游 T-Q1-callback 产出的 REST 轮询归一化事件
 * （群组ID+SEQ、消息类型、发送人 UserID、正文）转换为
 * T-Z2-task-domain 所需的 AgentTask.origin 结构（channel/chat/topic/message/actor）。
 *
 * 本模块只做纯函数式的归一化与校验，不涉及 IO 副作用（schema 读取除外）。
 */

export type ImChannel = 'im';

/** 上游轮询事件的消息类型（冻结于 T-Q1-callback 约定）。 */
export type PollMessageType = 'text' | 'image' | 'file' | 'voice' | 'video' | 'system';

/** 上游 T-Q1-callback 输出的归一化事件形状。 */
export interface PollEvent {
  /** 群组 ID（chat 维度）。 */
  groupId: string;
  /** 群内单调递增序号。 */
  seq: number;
  /** 消息类型。 */
  messageType: PollMessageType;
  /** 发送人 UserID。 */
  senderUserId: string;
  /** 正文（文本消息为文本，其它类型可为描述/占位）。 */
  body: string;
  /** 可选：话题/线程 ID。 */
  topicId?: string;
  /** 可选：消息唯一 ID（缺省时由 groupId+seq 派生）。 */
  messageId?: string;
  /** 可选：服务端时间戳（毫秒）。 */
  timestamp?: number;
}

/** T-Z2-task-domain 要求的 origin 结构。 */
export interface TaskOrigin {
  channel: string;
  chat: string;
  topic: string;
  message: string;
  actor: string;
}

/** 归一化后的入口事件。 */
export interface NormalizedEntryEvent {
  /** 稳定幂等键：channel:chat:message。 */
  idempotencyKey: string;
  origin: TaskOrigin;
  messageType: PollMessageType;
  body: string;
  seq: number;
  timestamp: number;
}

/** 错误码枚举。 */
export type EntryErrorCode =
  | 'INVALID_INPUT'
  | 'MISSING_FIELD'
  | 'INVALID_SEQ'
  | 'INVALID_MESSAGE_TYPE'
  | 'DUPLICATE_EVENT';

export class EntryError extends Error {
  public readonly code: EntryErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: EntryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'EntryError';
    this.code = code;
    this.details = details;
  }
}

const VALID_MESSAGE_TYPES: ReadonlySet<string> = new Set<PollMessageType>([
  'text',
  'image',
  'file',
  'voice',
  'video',
  'system',
]);

const DEFAULT_TOPIC = 'default';
const CHANNEL: ImChannel = 'im';

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * 校验上游轮询事件入参。
 * @throws EntryError 参数非法时抛出带错误码的异常。
 */
export function validatePollEvent(input: unknown): PollEvent {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new EntryError('INVALID_INPUT', 'poll event must be a non-null object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.groupId)) {
    throw new EntryError('MISSING_FIELD', 'groupId is required and must be a non-empty string', {
      field: 'groupId',
    });
  }
  if (!isNonEmptyString(raw.senderUserId)) {
    throw new EntryError('MISSING_FIELD', 'senderUserId is required and must be a non-empty string', {
      field: 'senderUserId',
    });
  }
  if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0) {
    throw new EntryError('INVALID_SEQ', 'seq must be a non-negative integer', { field: 'seq' });
  }
  if (!isNonEmptyString(raw.messageType) || !VALID_MESSAGE_TYPES.has(raw.messageType)) {
    throw new EntryError(
      'INVALID_MESSAGE_TYPE',
      `messageType must be one of: ${[...VALID_MESSAGE_TYPES].join(', ')}`,
      { field: 'messageType' },
    );
  }
  if (typeof raw.body !== 'string') {
    throw new EntryError('MISSING_FIELD', 'body must be a string', { field: 'body' });
  }
  if (raw.topicId !== undefined && !isNonEmptyString(raw.topicId)) {
    throw new EntryError('INVALID_INPUT', 'topicId must be a non-empty string when provided', {
      field: 'topicId',
    });
  }
  if (raw.messageId !== undefined && !isNonEmptyString(raw.messageId)) {
    throw new EntryError('INVALID_INPUT', 'messageId must be a non-empty string when provided', {
      field: 'messageId',
    });
  }
  if (
    raw.timestamp !== undefined &&
    (typeof raw.timestamp !== 'number' || !Number.isFinite(raw.timestamp) || raw.timestamp < 0)
  ) {
    throw new EntryError('INVALID_INPUT', 'timestamp must be a non-negative finite number', {
      field: 'timestamp',
    });
  }

  const event: PollEvent = {
    groupId: raw.groupId,
    seq: raw.seq,
    messageType: raw.messageType as PollMessageType,
    senderUserId: raw.senderUserId,
    body: raw.body,
  };
  if (raw.topicId !== undefined) event.topicId = raw.topicId as string;
  if (raw.messageId !== undefined) event.messageId = raw.messageId as string;
  if (raw.timestamp !== undefined) event.timestamp = raw.timestamp as number;
  return event;
}

/** 由群组+SEQ 派生稳定消息 ID。 */
export function deriveMessageId(event: PollEvent): string {
  return event.messageId ?? `${event.groupId}#${event.seq}`;
}

/** 构造幂等键。 */
export function buildIdempotencyKey(origin: TaskOrigin): string {
  return `${origin.channel}:${origin.chat}:${origin.message}`;
}

/**
 * 将上游轮询事件归一化为入口事件（含 origin）。
 * @throws EntryError 参数非法时抛出带错误码的异常。
 */
export function normalizePollEvent(input: unknown): NormalizedEntryEvent {
  const event = validatePollEvent(input);
  const message = deriveMessageId(event);
  const origin: TaskOrigin = {
    channel: CHANNEL,
    chat: event.groupId,
    topic: event.topicId ?? DEFAULT_TOPIC,
    message,
    actor: event.senderUserId,
  };
  return {
    idempotencyKey: buildIdempotencyKey(origin),
    origin,
    messageType: event.messageType,
    body: event.body,
    seq: event.seq,
    timestamp: event.timestamp ?? Date.now(),
  };
}

/**
 * 批量归一化，保持输入顺序；遇到非法项抛出 EntryError。
 */
export function normalizePollEvents(inputs: readonly unknown[]): NormalizedEntryEvent[] {
  if (!Array.isArray(inputs)) {
    throw new EntryError('INVALID_INPUT', 'inputs must be an array');
  }
  return inputs.map((item) => normalizePollEvent(item));
}

/**
 * 幂等去重器：同一幂等键只接受一次。
 * 用于入口适配层的重复提交防护。
 */
export class IdempotencyGuard {
  private readonly seen = new Set<string>();

  /**
   * 记录事件；若已存在则抛出 DUPLICATE_EVENT。
   * @returns 首次提交返回 true。
   */
  public accept(event: NormalizedEntryEvent): boolean {
    if (this.seen.has(event.idempotencyKey)) {
      throw new EntryError('DUPLICATE_EVENT', 'duplicate event submission', {
        idempotencyKey: event.idempotencyKey,
      });
    }
    this.seen.add(event.idempotencyKey);
    return true;
  }

  public has(key: string): boolean {
    return this.seen.has(key);
  }

  public get size(): number {
    return this.seen.size;
  }
}

/** 读取并解析 event.schema.json（供外部校验器使用）。 */
export function loadEventSchema(): Record<string, unknown> {
  const here = dirname(fileURLToPath(import.meta.url));
  const schemaPath = join(here, 'event.schema.json');
  const text = readFileSync(schemaPath, 'utf8');
  return JSON.parse(text) as Record<string, unknown>;
}
