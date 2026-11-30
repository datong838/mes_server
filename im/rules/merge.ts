/**
 * Q3-throttle / merge: 同类提醒合并（与 T-Q2-notify 的“同类提醒合并”约定对齐）。
 *
 * 设计要点：
 * - 纯函数：输入一批提醒事件，按 (category, targetKey) 归并到时间桶内。
 * - 可注入时钟，便于测试。
 * - 分层：validate（入参校验）→ service（合并编排）→ 无状态（纯计算）。
 * - 幂等：同一 idempotencyKey 的事件只保留首次，重复提交不重复计数。
 */

/** 错误码。 */
export type MergeErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_WINDOW'
  | 'INVALID_EVENT'
  | 'INVALID_TIMESTAMP';

/** 业务错误。 */
export interface MergeError {
  readonly code: MergeErrorCode;
  readonly message: string;
}

/** 类型守卫：泛型化入参，避免收窄失败。 */
export function isMergeError<T>(v: T | MergeError): v is MergeError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

/** 单条提醒事件。 */
export interface NotifyEvent {
  /** 事件唯一键（幂等）。 */
  readonly idempotencyKey: string;
  /** 类别，例如 'message' | 'mention' | 'system'。 */
  readonly category: string;
  /** 合并目标键，例如会话 id 或用户 id。 */
  readonly targetKey: string;
  /** 事件时间戳（毫秒）。 */
  readonly at: number;
  /** 可选标题/正文，用于合并后展示。 */
  readonly title?: string;
}

/** 合并配置。 */
export interface MergeConfig {
  /** 合并窗口（毫秒），必须 > 0。 */
  readonly windowMs: number;
}

/** 合并结果分组。 */
export interface MergedGroup {
  readonly category: string;
  readonly targetKey: string;
  /** 组内事件数（去重后）。 */
  readonly count: number;
  /** 组内最早事件时间。 */
  readonly firstAt: number;
  /** 组内最晚事件时间。 */
  readonly lastAt: number;
  /** 组内事件键（去重后，按时间升序）。 */
  readonly keys: readonly string[];
}

/** 合并结果。 */
export interface MergeResult {
  readonly groups: readonly MergedGroup[];
  /** 被丢弃的重复事件数（幂等去重）。 */
  readonly dedupedCount: number;
}

/** 依赖注入。 */
export interface MergeDeps {
  readonly now?: () => number;
}

/** 入参校验：配置。 */
export function validateMergeConfig(config: MergeConfig): MergeError | null {
  if (config == null || typeof config !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'config 必须为对象' };
  }
  if (
    typeof config.windowMs !== 'number' ||
    !Number.isFinite(config.windowMs) ||
    config.windowMs <= 0
  ) {
    return { code: 'INVALID_WINDOW', message: 'windowMs 必须为正有限数' };
  }
  return null;
}

/** 入参校验：单条事件。 */
export function validateNotifyEvent(event: NotifyEvent): MergeError | null {
  if (event == null || typeof event !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'event 必须为对象' };
  }
  if (
    typeof event.idempotencyKey !== 'string' ||
    event.idempotencyKey.length === 0
  ) {
    return { code: 'INVALID_EVENT', message: 'idempotencyKey 必须为非空字符串' };
  }
  if (typeof event.category !== 'string' || event.category.length === 0) {
    return { code: 'INVALID_EVENT', message: 'category 必须为非空字符串' };
  }
  if (typeof event.targetKey !== 'string' || event.targetKey.length === 0) {
    return { code: 'INVALID_EVENT', message: 'targetKey 必须为非空字符串' };
  }
  if (typeof event.at !== 'number' || !Number.isFinite(event.at)) {
    return { code: 'INVALID_TIMESTAMP', message: 'at 必须为有限数' };
  }
  return null;
}

/** 合并服务。 */
export class MergeService {
  private readonly now: () => number;

  constructor(deps: MergeDeps = {}) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * 合并一批事件。
   * 规则：按 (category, targetKey) 分组；组内按时间桶 windowMs 切分；
   * 同一 idempotencyKey 只保留首次出现。
   */
  merge(
    config: MergeConfig,
    events: readonly NotifyEvent[],
  ): MergeResult | MergeError {
    const cfgErr = validateMergeConfig(config);
    if (cfgErr !== null) {
      return cfgErr;
    }
    if (!Array.isArray(events)) {
      return { code: 'INVALID_ARGUMENT', message: 'events 必须为数组' };
    }

    const seen = new Set<string>();
    let dedupedCount = 0;
    const accepted: NotifyEvent[] = [];

    for (const event of events) {
      const err = validateNotifyEvent(event);
      if (err !== null) {
        return err;
      }
      if (seen.has(event.idempotencyKey)) {
        dedupedCount += 1;
        continue;
      }
      seen.add(event.idempotencyKey);
      accepted.push(event);
    }

    // 按 (category, targetKey) 分组。
    const byGroup = new Map<string, NotifyEvent[]>();
    for (const event of accepted) {
      const groupKey = `${event.category}\u0000${event.targetKey}`;
      const list = byGroup.get(groupKey);
      if (list === undefined) {
        byGroup.set(groupKey, [event]);
      } else {
        list.push(event);
      }
    }

    const groups: MergedGroup[] = [];
    for (const list of byGroup.values()) {
      const sorted = [...list].sort((a, b) => a.at - b.at);
      // 按时间桶切分：以组内最早事件为锚点。
      const first = sorted[0];
      if (first === undefined) {
        continue;
      }
      const anchor = first.at;
      const buckets = new Map<number, NotifyEvent[]>();
      for (const event of sorted) {
        const bucketIndex = Math.floor((event.at - anchor) / config.windowMs);
        const bucket = buckets.get(bucketIndex);
        if (bucket === undefined) {
          buckets.set(bucketIndex, [event]);
        } else {
          bucket.push(event);
        }
      }
      const bucketIndexes = [...buckets.keys()].sort((a, b) => a - b);
      for (const idx of bucketIndexes) {
        const bucket = buckets.get(idx);
        if (bucket === undefined || bucket.length === 0) {
          continue;
        }
        const bucketSorted = [...bucket].sort((a, b) => a.at - b.at);
        const head = bucketSorted[0];
        const tail = bucketSorted[bucketSorted.length - 1];
        if (head === undefined || tail === undefined) {
          continue;
        }
        groups.push({
          category: head.category,
          targetKey: head.targetKey,
          count: bucketSorted.length,
          firstAt: head.at,
          lastAt: tail.at,
          keys: bucketSorted.map((e) => e.idempotencyKey),
        });
      }
    }

    groups.sort((a, b) => {
      if (a.firstAt !== b.firstAt) {
        return a.firstAt - b.firstAt;
      }
      if (a.category !== b.category) {
        return a.category < b.category ? -1 : 1;
      }
      if (a.targetKey !== b.targetKey) {
        return a.targetKey < b.targetKey ? -1 : 1;
      }
      return 0;
    });

    return { groups, dedupedCount };
  }

  /** 当前注入时钟（供上层调试/测试）。 */
  currentTime(): number {
    return this.now();
  }
}

/** 便捷工厂。 */
export function createMergeService(deps: MergeDeps = {}): MergeService {
  return new MergeService(deps);
}
