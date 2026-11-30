/**
 * Q1-degrade: IM 降级兜底策略
 *
 * 当 IM 发送通道（T-Q1-send-api）不可用时，按优先级选择降级通道：
 *   im -> webhook -> email -> queue(延迟重试) -> drop(记录并告警)
 *
 * 本模块只做「通道选择 + 幂等 + 结果归一」，不直接依赖具体通道实现，
 * 通过注入的 ChannelSender 完成实际投递，便于测试与替换。
 */

export type DegradeChannel = 'im' | 'webhook' | 'email' | 'queue' | 'drop';

export interface DegradeMessage {
  /** 幂等键：同一 idempotencyKey 只投递一次 */
  idempotencyKey: string;
  /** 目标岗位账号或用户标识 */
  target: string;
  /** 文本内容（自定义消息已序列化为文本） */
  text: string;
  /** 业务来源，便于审计 */
  source?: string;
}

export interface ChannelSender {
  channel: DegradeChannel;
  /** 返回 true 表示投递成功；抛错或 false 视为失败，进入下一通道 */
  send(message: DegradeMessage): Promise<boolean>;
}

export type DegradeErrorCode =
  | 'INVALID_MESSAGE'
  | 'NO_CHANNEL_AVAILABLE'
  | 'DUPLICATE_SUPPRESSED';

export interface DegradeError {
  code: DegradeErrorCode;
  message: string;
}

export type DegradeResult =
  | {
      ok: true;
      channel: DegradeChannel;
      idempotencyKey: string;
      attempts: DegradeChannel[];
      duplicate: boolean;
    }
  | { ok: false; error: DegradeError; attempts: DegradeChannel[] };

/** 默认降级顺序（不含 im，im 由调用方作为首选通道显式传入） */
export const DEFAULT_FALLBACK_ORDER: readonly DegradeChannel[] = [
  'webhook',
  'email',
  'queue',
  'drop',
];

const MAX_KEY_LENGTH = 256;
const MAX_TEXT_LENGTH = 32_000;

/** 入参校验：返回错误码或 null */
export function validateMessage(message: unknown): DegradeError | null {
  if (typeof message !== 'object' || message === null) {
    return { code: 'INVALID_MESSAGE', message: 'message must be an object' };
  }
  const m = message as Partial<DegradeMessage>;
  if (typeof m.idempotencyKey !== 'string' || m.idempotencyKey.trim() === '') {
    return { code: 'INVALID_MESSAGE', message: 'idempotencyKey is required' };
  }
  if (m.idempotencyKey.length > MAX_KEY_LENGTH) {
    return { code: 'INVALID_MESSAGE', message: 'idempotencyKey too long' };
  }
  if (typeof m.target !== 'string' || m.target.trim() === '') {
    return { code: 'INVALID_MESSAGE', message: 'target is required' };
  }
  if (typeof m.text !== 'string' || m.text.trim() === '') {
    return { code: 'INVALID_MESSAGE', message: 'text is required' };
  }
  if (m.text.length > MAX_TEXT_LENGTH) {
    return { code: 'INVALID_MESSAGE', message: 'text too long' };
  }
  return null;
}

/** 幂等存储：记录已成功投递的 key -> 通道 */
export interface IdempotencyStore {
  get(key: string): DegradeChannel | undefined;
  set(key: string, channel: DegradeChannel): void;
}

export function createMemoryIdempotencyStore(): IdempotencyStore {
  const map = new Map<string, DegradeChannel>();
  return {
    get: (key) => map.get(key),
    set: (key, channel) => {
      map.set(key, channel);
    },
  };
}

export interface DegradeOptions {
  /** 首选通道（通常是 im），失败后按 fallbackOrder 依次尝试 */
  primary?: ChannelSender;
  /** 降级通道，按数组顺序尝试 */
  fallbacks: ChannelSender[];
  /** 幂等存储，默认内存实现 */
  store?: IdempotencyStore;
  /** 告警回调，drop 通道触发 */
  onDrop?: (message: DegradeMessage, attempts: DegradeChannel[]) => void;
}

/**
 * 执行降级投递。
 * - 参数非法 -> INVALID_MESSAGE
 * - 幂等键已成功投递 -> ok:true, duplicate:true（不重复发送）
 * - 所有通道失败 -> NO_CHANNEL_AVAILABLE
 */
export async function degradeSend(
  message: DegradeMessage,
  options: DegradeOptions,
): Promise<DegradeResult> {
  const attempts: DegradeChannel[] = [];

  const invalid = validateMessage(message);
  if (invalid) {
    return { ok: false, error: invalid, attempts };
  }

  const store = options.store ?? createMemoryIdempotencyStore();
  const previous = store.get(message.idempotencyKey);
  if (previous !== undefined) {
    return {
      ok: true,
      channel: previous,
      idempotencyKey: message.idempotencyKey,
      attempts,
      duplicate: true,
    };
  }

  const senders: ChannelSender[] = [];
  if (options.primary) {
    senders.push(options.primary);
  }
  senders.push(...options.fallbacks);

  if (senders.length === 0) {
    return {
      ok: false,
      error: { code: 'NO_CHANNEL_AVAILABLE', message: 'no channel configured' },
      attempts,
    };
  }

  for (const sender of senders) {
    attempts.push(sender.channel);
    let delivered = false;
    try {
      delivered = await sender.send(message);
    } catch {
      delivered = false;
    }
    if (delivered) {
      store.set(message.idempotencyKey, sender.channel);
      if (sender.channel === 'drop' && options.onDrop) {
        options.onDrop(message, attempts);
      }
      return {
        ok: true,
        channel: sender.channel,
        idempotencyKey: message.idempotencyKey,
        attempts,
        duplicate: false,
      };
    }
  }

  return {
    ok: false,
    error: {
      code: 'NO_CHANNEL_AVAILABLE',
      message: 'all channels failed',
    },
    attempts,
  };
}

/** 构造一个总是失败的通道，用于测试或显式禁用 */
export function failingSender(channel: DegradeChannel): ChannelSender {
  return {
    channel,
    send: async () => false,
  };
}

/** 构造一个总是成功的通道 */
export function okSender(channel: DegradeChannel): ChannelSender {
  return {
    channel,
    send: async () => true,
  };
}
