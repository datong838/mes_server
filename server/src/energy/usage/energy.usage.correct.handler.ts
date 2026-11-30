import { randomUUID } from 'node:crypto';

/**
 * energy.usage.correct
 * 修正一条能耗用量记录（人工校正），写入校正流水并更新用量记录。
 *
 * 分层：handler（校验+编排） / service（业务规则） / repo（数据访问）。
 * 本文件内合并三层，但边界清晰、错误码明确。
 */

// ---------------------------------------------------------------------------
// 错误码与错误类型
// ---------------------------------------------------------------------------

export const EnergyUsageCorrectErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  IDEMPOTENT_REPLAY: 'IDEMPOTENT_REPLAY',
  INTERNAL: 'INTERNAL',
} as const;

export type EnergyUsageCorrectErrorCode =
  (typeof EnergyUsageCorrectErrorCode)[keyof typeof EnergyUsageCorrectErrorCode];

export class EnergyUsageCorrectError extends Error {
  readonly code: EnergyUsageCorrectErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: EnergyUsageCorrectErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'EnergyUsageCorrectError';
    this.code = code;
    this.details = details;
  }
}

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败。 */
export function isEnergyUsageCorrectError<T>(
  value: T | EnergyUsageCorrectError,
): value is EnergyUsageCorrectError {
  return value instanceof EnergyUsageCorrectError;
}

// ---------------------------------------------------------------------------
// 领域类型
// ---------------------------------------------------------------------------

export type UsageUnit = 'kWh' | 'm3' | 'GJ';

const USAGE_UNITS: readonly UsageUnit[] = ['kWh', 'm3', 'GJ'];

/** 请求：修正能耗用量 */
export interface CorrectEnergyUsageRequest {
  /** 幂等键，必填，同一 key 重复提交返回首次结果 */
  requestId: string;
  /** 用量记录 ID */
  usageId: string;
  /** 修正后的用量值，必须 >= 0 */
  correctedValue: number;
  /** 单位 */
  unit: UsageUnit;
  /** 修正原因，必填 */
  reason: string;
  /** 操作人 */
  operatorId: string;
  /** 客户端时间戳（ISO8601），可选 */
  occurredAt?: string;
}

/** 响应：修正结果 */
export interface CorrectEnergyUsageResponse {
  usageId: string;
  correctedValue: number;
  unit: UsageUnit;
  previousValue: number;
  correctionId: string;
  correctedAt: string;
  /** true 表示本次为幂等重放，未产生新的写入 */
  replayed: boolean;
}

/** 用量记录（repo 层实体） */
export interface EnergyUsageRecord {
  usageId: string;
  siteId: string;
  meterId: string;
  value: number;
  unit: UsageUnit;
  updatedAt: string;
}

/** 校正流水（repo 层实体） */
export interface EnergyUsageCorrectionRecord {
  correctionId: string;
  usageId: string;
  previousValue: number;
  correctedValue: number;
  unit: UsageUnit;
  reason: string;
  operatorId: string;
  requestId: string;
  correctedAt: string;
}

// ---------------------------------------------------------------------------
// Repo 层接口
// ---------------------------------------------------------------------------

export interface EnergyUsageRepo {
  findUsageById(usageId: string): Promise<EnergyUsageRecord | null>;
  findCorrectionByRequestId(
    requestId: string,
  ): Promise<EnergyUsageCorrectionRecord | null>;
  /** 原子更新用量值，返回更新后的记录；记录不存在返回 null */
  updateUsageValue(
    usageId: string,
    correctedValue: number,
    updatedAt: string,
  ): Promise<EnergyUsageRecord | null>;
  insertCorrection(
    record: EnergyUsageCorrectionRecord,
  ): Promise<EnergyUsageCorrectionRecord>;
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface EnergyUsageCorrectDeps {
  repo: EnergyUsageRepo;
  /** 时钟，默认 () => new Date() */
  now?: () => Date;
  /** ID 生成器，默认 randomUUID（两边都是函数，保持一致） */
  newId?: () => string;
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isUsageUnit(value: unknown): value is UsageUnit {
  return typeof value === 'string' && (USAGE_UNITS as readonly string[]).includes(value);
}

/**
 * 运行时校验请求。入参为 unknown，收窄后返回强类型请求。
 * 不改变已强类型参数的静态类型，仅做运行时判空。
 */
export function validateCorrectRequest(
  input: unknown,
): CorrectEnergyUsageRequest {
  if (input == null || typeof input !== 'object') {
    throw new EnergyUsageCorrectError(
      EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }

  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.requestId)) {
    throw new EnergyUsageCorrectError(
      EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
      'requestId is required',
      { field: 'requestId' },
    );
  }
  if (!isNonEmptyString(raw.usageId)) {
    throw new EnergyUsageCorrectError(
      EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
      'usageId is required',
      { field: 'usageId' },
    );
  }
  if (!isFiniteNonNegativeNumber(raw.correctedValue)) {
    throw new EnergyUsageCorrectError(
      EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
      'correctedValue must be a finite number >= 0',
      { field: 'correctedValue' },
    );
  }
  if (!isUsageUnit(raw.unit)) {
    throw new EnergyUsageCorrectError(
      EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
      `unit must be one of ${USAGE_UNITS.join(', ')}`,
      { field: 'unit' },
    );
  }
  if (!isNonEmptyString(raw.reason)) {
    throw new EnergyUsageCorrectError(
      EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
      'reason is required',
      { field: 'reason' },
    );
  }
  if (!isNonEmptyString(raw.operatorId)) {
    throw new EnergyUsageCorrectError(
      EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
      'operatorId is required',
      { field: 'operatorId' },
    );
  }

  let occurredAt: string | undefined;
  if (raw.occurredAt !== undefined && raw.occurredAt !== null) {
    if (!isNonEmptyString(raw.occurredAt)) {
      throw new EnergyUsageCorrectError(
        EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
        'occurredAt must be a non-empty ISO8601 string',
        { field: 'occurredAt' },
      );
    }
    const parsed = Date.parse(raw.occurredAt);
    if (Number.isNaN(parsed)) {
      throw new EnergyUsageCorrectError(
        EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
        'occurredAt is not a valid ISO8601 timestamp',
        { field: 'occurredAt' },
      );
    }
    occurredAt = raw.occurredAt;
  }

  return {
    requestId: raw.requestId,
    usageId: raw.usageId,
    correctedValue: raw.correctedValue,
    unit: raw.unit,
    reason: raw.reason,
    operatorId: raw.operatorId,
    occurredAt,
  };
}

// ---------------------------------------------------------------------------
// Service 层
// ---------------------------------------------------------------------------

export interface EnergyUsageCorrectService {
  correct(input: unknown): Promise<CorrectEnergyUsageResponse>;
}

export function createEnergyUsageCorrectService(
  deps: EnergyUsageCorrectDeps,
): EnergyUsageCorrectService {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  return {
    async correct(input: unknown): Promise<CorrectEnergyUsageResponse> {
      const req = validateCorrectRequest(input);

      // 幂等：同一 requestId 已处理过则直接返回首次结果
      const existing = await deps.repo.findCorrectionByRequestId(req.requestId);
      if (existing !== null) {
        if (existing.usageId !== req.usageId) {
          throw new EnergyUsageCorrectError(
            EnergyUsageCorrectErrorCode.CONFLICT,
            'requestId already used for a different usageId',
            { requestId: req.requestId, usageId: existing.usageId },
          );
        }
        return {
          usageId: existing.usageId,
          correctedValue: existing.correctedValue,
          unit: existing.unit,
          previousValue: existing.previousValue,
          correctionId: existing.correctionId,
          correctedAt: existing.correctedAt,
          replayed: true,
        };
      }

      const usage = await deps.repo.findUsageById(req.usageId);
      if (usage === null) {
        throw new EnergyUsageCorrectError(
          EnergyUsageCorrectErrorCode.NOT_FOUND,
          `usage record not found: ${req.usageId}`,
          { usageId: req.usageId },
        );
      }

      if (usage.unit !== req.unit) {
        throw new EnergyUsageCorrectError(
          EnergyUsageCorrectErrorCode.INVALID_ARGUMENT,
          `unit mismatch: record unit is ${usage.unit}, request unit is ${req.unit}`,
          { field: 'unit', expected: usage.unit, actual: req.unit },
        );
      }

      const correctedAt = now().toISOString();
      const previousValue = usage.value;

      const updated = await deps.repo.updateUsageValue(
        req.usageId,
        req.correctedValue,
        correctedAt,
      );
      if (updated === null) {
        throw new EnergyUsageCorrectError(
          EnergyUsageCorrectErrorCode.NOT_FOUND,
          `usage record disappeared during update: ${req.usageId}`,
          { usageId: req.usageId },
        );
      }

      const correction: EnergyUsageCorrectionRecord = {
        correctionId: newId(),
        usageId: req.usageId,
        previousValue,
        correctedValue: req.correctedValue,
        unit: req.unit,
        reason: req.reason,
        operatorId: req.operatorId,
        requestId: req.requestId,
        correctedAt,
      };

      const saved = await deps.repo.insertCorrection(correction);

      return {
        usageId: saved.usageId,
        correctedValue: saved.correctedValue,
        unit: saved.unit,
        previousValue: saved.previousValue,
        correctionId: saved.correctionId,
        correctedAt: saved.correctedAt,
        replayed: false,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Handler 层
// ---------------------------------------------------------------------------

export interface HandlerResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: { code: EnergyUsageCorrectErrorCode; message: string; details?: Record<string, unknown> };
}

export interface EnergyUsageCorrectHandler {
  handle(input: unknown): Promise<HandlerResult<CorrectEnergyUsageResponse>>;
}

export function createEnergyUsageCorrectHandler(
  deps: EnergyUsageCorrectDeps,
): EnergyUsageCorrectHandler {
  const service = createEnergyUsageCorrectService(deps);

  return {
    async handle(input: unknown): Promise<HandlerResult<CorrectEnergyUsageResponse>> {
      try {
        const data = await service.correct(input);
        return { ok: true, status: 200, data };
      } catch (err) {
        if (isEnergyUsageCorrectError(err)) {
          const status = statusForCode(err.code);
          return {
            ok: false,
            status,
            error: { code: err.code, message: err.message, details: err.details },
          };
        }
        const message = err instanceof Error ? err.message : 'unknown error';
        return {
          ok: false,
          status: 500,
          error: { code: EnergyUsageCorrectErrorCode.INTERNAL, message },
        };
      }
    },
  };
}

function statusForCode(code: EnergyUsageCorrectErrorCode): number {
  switch (code) {
    case EnergyUsageCorrectErrorCode.INVALID_ARGUMENT:
      return 400;
    case EnergyUsageCorrectErrorCode.NOT_FOUND:
      return 404;
    case EnergyUsageCorrectErrorCode.CONFLICT:
      return 409;
    case EnergyUsageCorrectErrorCode.IDEMPOTENT_REPLAY:
      return 200;
    case EnergyUsageCorrectErrorCode.INTERNAL:
      return 500;
    default:
      return 500;
  }
}

// ---------------------------------------------------------------------------
// 内存 Repo（供测试与本地运行）
// ---------------------------------------------------------------------------

export interface InMemoryEnergyUsageRepoOptions {
  usages?: EnergyUsageRecord[];
  corrections?: EnergyUsageCorrectionRecord[];
}

export class InMemoryEnergyUsageRepo implements EnergyUsageRepo {
  private readonly usages = new Map<string, EnergyUsageRecord>();
  private readonly corrections = new Map<string, EnergyUsageCorrectionRecord>();
  private readonly correctionsByRequestId = new Map<string, EnergyUsageCorrectionRecord>();

  constructor(options: InMemoryEnergyUsageRepoOptions = {}) {
    for (const u of options.usages ?? []) {
      this.usages.set(u.usageId, { ...u });
    }
    for (const c of options.corrections ?? []) {
      this.corrections.set(c.correctionId, { ...c });
      this.correctionsByRequestId.set(c.requestId, { ...c });
    }
  }

  async findUsageById(usageId: string): Promise<EnergyUsageRecord | null> {
    const found = this.usages.get(usageId);
    return found ? { ...found } : null;
  }

  async findCorrectionByRequestId(
    requestId: string,
  ): Promise<EnergyUsageCorrectionRecord | null> {
    const found = this.correctionsByRequestId.get(requestId);
    return found ? { ...found } : null;
  }

  async updateUsageValue(
    usageId: string,
    correctedValue: number,
    updatedAt: string,
  ): Promise<EnergyUsageRecord | null> {
    const found = this.usages.get(usageId);
    if (!found) {
      return null;
    }
    const next: EnergyUsageRecord = { ...found, value: correctedValue, updatedAt };
    this.usages.set(usageId, next);
    return { ...next };
  }

  async insertCorrection(
    record: EnergyUsageCorrectionRecord,
  ): Promise<EnergyUsageCorrectionRecord> {
    const existing = this.correctionsByRequestId.get(record.requestId);
    if (existing) {
      return { ...existing };
    }
    this.corrections.set(record.correctionId, { ...record });
    this.correctionsByRequestId.set(record.requestId, { ...record });
    return { ...record };
  }
}
