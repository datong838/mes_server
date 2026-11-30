/**
 * Q3-throttle: 消息节流 / 限流规则引擎（域 im，模块 I-RULE）。
 *
 * 设计要点：
 * - 纯函数式核心 + 可注入时钟（now），便于测试与确定性重放。
 * - 分层：validate（入参校验）→ service（业务编排）→ 内存 repo（状态存储）。
 * - 错误码统一为 ThrottleErrorCode，便于上层映射 HTTP 状态。
 * - 幂等：同一 idempotencyKey 重复提交返回首次结果，不重复计数。
 */

/** 错误码枚举（字符串字面量联合，strict 友好）。 */
export type ThrottleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_WINDOW'
  | 'INVALID_LIMIT'
  | 'INVALID_KEY'
  | 'INVALID_TIMESTAMP';

/** 业务错误对象。 */
export interface ThrottleError {
  readonly code: ThrottleErrorCode;
  readonly message: string;
}

/** 类型守卫：入参泛型化，避免收窄失败（TS2345）。 */
export function isThrottleError<T>(v: T | ThrottleError): v is ThrottleError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

/** 节流窗口配置。 */
export interface ThrottleConfig {
  /** 窗口长度（毫秒），必须 > 0。 */
  readonly windowMs: number;
  /** 窗口内允许的最大次数，必须 > 0。 */
  readonly limit: number;
}

/** 单次判定请求。 */
export interface ThrottleRequest {
  /** 限流维度键，例如 `user:123` 或 `conv:456`。 */
  readonly key: string;
  /** 幂等键；相同键重复提交只计一次。 */
  readonly idempotencyKey: string;
  /** 事件时间戳（毫秒）。缺省用注入时钟。 */
  readonly at?: number;
}

/** 判定结果。 */
export interface ThrottleDecision {
  /** 是否放行。 */
  readonly allowed: boolean;
  /** 当前窗口内已计数（含本次，若放行）。 */
  readonly count: number;
  /** 剩余可用次数。 */
  readonly remaining: number;
  /** 若被拒绝，建议的重试等待毫秒数；放行时为 0。 */
  readonly retryAfterMs: number;
  /** 是否命中幂等缓存（重复提交）。 */
  readonly replayed: boolean;
}

/** 依赖注入。 */
export interface ThrottleDeps {
  /** 时钟函数，默认 Date.now。 */
  readonly now?: () => number;
}

interface BucketEntry {
  readonly at: number;
}

interface Bucket {
  entries: BucketEntry[];
}

interface IdempotencyRecord {
  readonly decision: ThrottleDecision;
}

/** 内存 repo：按 key 维护滑动窗口 + 幂等记录。 */
export class ThrottleRepo {
  private readonly buckets = new Map<string, Bucket>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  getBucket(key: string): Bucket | undefined {
    return this.buckets.get(key);
  }

  ensureBucket(key: string): Bucket {
    const existing = this.buckets.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created: Bucket = { entries: [] };
    this.buckets.set(key, created);
    return created;
  }

  getIdempotent(idempotencyKey: string): ThrottleDecision | undefined {
    const rec = this.idempotency.get(idempotencyKey);
    return rec === undefined ? undefined : rec.decision;
  }

  saveIdempotent(idempotencyKey: string, decision: ThrottleDecision): void {
    this.idempotency.set(idempotencyKey, { decision });
  }

  /** 清理窗口外的过期条目，返回清理后的有效条目。 */
  prune(bucket: Bucket, now: number, windowMs: number): BucketEntry[] {
    const cutoff = now - windowMs;
    const kept = bucket.entries.filter((e) => e.at > cutoff);
    bucket.entries = kept;
    return kept;
  }
}

/** 入参校验：返回错误或 null。 */
export function validateThrottleConfig(
  config: ThrottleConfig,
): ThrottleError | null {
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
  if (
    typeof config.limit !== 'number' ||
    !Number.isInteger(config.limit) ||
    config.limit <= 0
  ) {
    return { code: 'INVALID_LIMIT', message: 'limit 必须为正整数' };
  }
  return null;
}

/** 入参校验：请求体。 */
export function validateThrottleRequest(
  req: ThrottleRequest,
): ThrottleError | null {
  if (req == null || typeof req !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request 必须为对象' };
  }
  if (typeof req.key !== 'string' || req.key.length === 0) {
    return { code: 'INVALID_KEY', message: 'key 必须为非空字符串' };
  }
  if (
    typeof req.idempotencyKey !== 'string' ||
    req.idempotencyKey.length === 0
  ) {
    return { code: 'INVALID_KEY', message: 'idempotencyKey 必须为非空字符串' };
  }
  if (req.at !== undefined) {
    if (typeof req.at !== 'number' || !Number.isFinite(req.at)) {
      return { code: 'INVALID_TIMESTAMP', message: 'at 必须为有限数' };
    }
  }
  return null;
}

/** 节流服务：编排校验 + 判定 + 幂等。 */
export class ThrottleService {
  private readonly repo: ThrottleRepo;
  private readonly now: () => number;

  constructor(deps: ThrottleDeps = {}, repo?: ThrottleRepo) {
    this.repo = repo ?? new ThrottleRepo();
    this.now = deps.now ?? Date.now;
  }

  /**
   * 判定一次请求是否放行。
   * 返回 ThrottleDecision 或 ThrottleError。
   */
  check(
    config: ThrottleConfig,
    req: ThrottleRequest,
  ): ThrottleDecision | ThrottleError {
    const cfgErr = validateThrottleConfig(config);
    if (cfgErr !== null) {
      return cfgErr;
    }
    const reqErr = validateThrottleRequest(req);
    if (reqErr !== null) {
      return reqErr;
    }

    const cached = this.repo.getIdempotent(req.idempotencyKey);
    if (cached !== undefined) {
      return { ...cached, replayed: true };
    }

    const now = req.at ?? this.now();
    const bucket = this.repo.ensureBucket(req.key);
    const active = this.repo.prune(bucket, now, config.windowMs);

    if (active.length >= config.limit) {
      const oldest = active[0];
      const retryAfterMs =
        oldest === undefined
          ? config.windowMs
          : Math.max(0, oldest.at + config.windowMs - now);
      const decision: ThrottleDecision = {
        allowed: false,
        count: active.length,
        remaining: 0,
        retryAfterMs,
        replayed: false,
      };
      this.repo.saveIdempotent(req.idempotencyKey, decision);
      return decision;
    }

    bucket.entries.push({ at: now });
    const count = active.length + 1;
    const decision: ThrottleDecision = {
      allowed: true,
      count,
      remaining: Math.max(0, config.limit - count),
      retryAfterMs: 0,
      replayed: false,
    };
    this.repo.saveIdempotent(req.idempotencyKey, decision);
    return decision;
  }
}

/** 便捷工厂。 */
export function createThrottleService(deps: ThrottleDeps = {}): ThrottleService {
  return new ThrottleService(deps);
}
