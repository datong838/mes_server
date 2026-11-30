/**
 * I-OBSV: 观察者环形缓冲区。
 *
 * 用于在 IM 域中旁听消息流：默认静默旁听，只把最近的消息保存在
 * 有界环形缓冲里，供 candidate 模块做唤醒候选评估。
 *
 * 设计要点：
 * - 固定容量环形缓冲，O(1) 写入，内存有界。
 * - 每条消息带单调递增序号，便于下游做增量消费。
 * - 支持按会话过滤、按时间窗口裁剪。
 */

export interface ObservedMessage {
  /** 全局单调递增序号（由 buffer 分配） */
  readonly seq: number;
  /** 会话 id */
  readonly conversationId: string;
  /** 发送者 id */
  readonly senderId: string;
  /** 消息文本 */
  readonly text: string;
  /** 是否 @ 了机器人 */
  readonly mentionsBot: boolean;
  /** 是否命中指令词 */
  readonly isCommand: boolean;
  /** 是否属于任务话题 */
  readonly isTaskTopic: boolean;
  /** 时间戳（毫秒） */
  readonly at: number;
}

export type ObservedMessageInput = Omit<ObservedMessage, 'seq'>;

export interface BufferOptions {
  /** 容量，必须为正整数 */
  readonly capacity: number;
}

export class ObserverBufferError extends Error {
  constructor(
    readonly code: 'E_INVALID_CAPACITY' | 'E_INVALID_MESSAGE' | 'E_INVALID_WINDOW',
    message: string,
  ) {
    super(message);
    this.name = 'ObserverBufferError';
  }
}

function assertNonEmptyString(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ObserverBufferError('E_INVALID_MESSAGE', `field ${field} must be a non-empty string`);
  }
}

function assertFiniteNumber(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ObserverBufferError('E_INVALID_MESSAGE', `field ${field} must be a finite number`);
  }
}

function validateInput(input: ObservedMessageInput): void {
  if (input === null || typeof input !== 'object') {
    throw new ObserverBufferError('E_INVALID_MESSAGE', 'message must be an object');
  }
  assertNonEmptyString(input.conversationId, 'conversationId');
  assertNonEmptyString(input.senderId, 'senderId');
  if (typeof input.text !== 'string') {
    throw new ObserverBufferError('E_INVALID_MESSAGE', 'field text must be a string');
  }
  if (typeof input.mentionsBot !== 'boolean') {
    throw new ObserverBufferError('E_INVALID_MESSAGE', 'field mentionsBot must be a boolean');
  }
  if (typeof input.isCommand !== 'boolean') {
    throw new ObserverBufferError('E_INVALID_MESSAGE', 'field isCommand must be a boolean');
  }
  if (typeof input.isTaskTopic !== 'boolean') {
    throw new ObserverBufferError('E_INVALID_MESSAGE', 'field isTaskTopic must be a boolean');
  }
  assertFiniteNumber(input.at, 'at');
}

/**
 * 有界环形缓冲。
 */
export class ObserverBuffer {
  private readonly capacity: number;
  private readonly slots: (ObservedMessage | undefined)[];
  private head = 0; // 下一个写入位置
  private size = 0;
  private nextSeq = 1;

  constructor(options: BufferOptions) {
    if (
      options === null ||
      typeof options !== 'object' ||
      !Number.isInteger(options.capacity) ||
      options.capacity <= 0
    ) {
      throw new ObserverBufferError('E_INVALID_CAPACITY', 'capacity must be a positive integer');
    }
    this.capacity = options.capacity;
    this.slots = new Array<ObservedMessage | undefined>(options.capacity).fill(undefined);
  }

  get length(): number {
    return this.size;
  }

  get maxCapacity(): number {
    return this.capacity;
  }

  /** 写入一条消息，返回分配了 seq 的不可变副本。 */
  push(input: ObservedMessageInput): ObservedMessage {
    validateInput(input);
    const message: ObservedMessage = Object.freeze({
      seq: this.nextSeq,
      conversationId: input.conversationId,
      senderId: input.senderId,
      text: input.text,
      mentionsBot: input.mentionsBot,
      isCommand: input.isCommand,
      isTaskTopic: input.isTaskTopic,
      at: input.at,
    });
    this.nextSeq += 1;
    this.slots[this.head] = message;
    this.head = (this.head + 1) % this.capacity;
    if (this.size < this.capacity) {
      this.size += 1;
    }
    return message;
  }

  /** 按写入顺序（旧 -> 新）返回全部消息快照。 */
  snapshot(): ObservedMessage[] {
    const out: ObservedMessage[] = [];
    const start = (this.head - this.size + this.capacity) % this.capacity;
    for (let i = 0; i < this.size; i += 1) {
      const slot = this.slots[(start + i) % this.capacity];
      if (slot !== undefined) {
        out.push(slot);
      }
    }
    return out;
  }

  /** 返回 seq 大于 afterSeq 的消息（旧 -> 新）。 */
  since(afterSeq: number): ObservedMessage[] {
    if (!Number.isFinite(afterSeq)) {
      throw new ObserverBufferError('E_INVALID_WINDOW', 'afterSeq must be a finite number');
    }
    return this.snapshot().filter((m) => m.seq > afterSeq);
  }

  /** 按会话过滤。 */
  byConversation(conversationId: string): ObservedMessage[] {
    assertNonEmptyString(conversationId, 'conversationId');
    return this.snapshot().filter((m) => m.conversationId === conversationId);
  }

  /** 返回时间窗口 [fromAt, toAt] 内的消息（旧 -> 新）。 */
  window(fromAt: number, toAt: number): ObservedMessage[] {
    if (!Number.isFinite(fromAt) || !Number.isFinite(toAt)) {
      throw new ObserverBufferError('E_INVALID_WINDOW', 'window bounds must be finite numbers');
    }
    if (fromAt > toAt) {
      throw new ObserverBufferError('E_INVALID_WINDOW', 'fromAt must be <= toAt');
    }
    return this.snapshot().filter((m) => m.at >= fromAt && m.at <= toAt);
  }

  /** 清空缓冲，但保留 seq 单调性。 */
  clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.size = 0;
  }
}
