import { randomUUID } from 'node:crypto';

/**
 * customerConfirmation.freezePackage
 *
 * 冻结客户确认单对应的包（package），冻结后不可再修改。
 * 分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）
 * 全部合并在本文件内，但职责边界清晰。
 */

// ---------------------------------------------------------------------------
// 错误码与错误类型
// ---------------------------------------------------------------------------

export const FreezePackageErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  ALREADY_FROZEN: 'ALREADY_FROZEN',
  CONFLICT: 'CONFLICT',
  INTERNAL: 'INTERNAL',
} as const;

export type FreezePackageErrorCode =
  (typeof FreezePackageErrorCode)[keyof typeof FreezePackageErrorCode];

export class FreezePackageError extends Error {
  readonly code: FreezePackageErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: FreezePackageErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FreezePackageError';
    this.code = code;
    this.details = details;
  }
}

/** 泛型化类型守卫：入参类型必须泛型化，避免收窄失败。 */
export function isFreezePackageError<T>(v: T | FreezePackageError): v is FreezePackageError {
  return v instanceof FreezePackageError;
}

// ---------------------------------------------------------------------------
// 领域模型
// ---------------------------------------------------------------------------

export type PackageStatus = 'DRAFT' | 'FROZEN';

export interface PackageRecord {
  readonly packageId: string;
  readonly customerId: string;
  readonly confirmationId: string;
  readonly status: PackageStatus;
  readonly version: number;
  readonly frozenAt: string | null;
  readonly frozenBy: string | null;
}

export interface FreezePackageRequest {
  readonly packageId: string;
  readonly customerId: string;
  readonly confirmationId: string;
  readonly operatorId: string;
  /** 幂等键：同一 key 重复提交返回同一结果 */
  readonly idempotencyKey: string;
  /** 期望版本号，用于乐观锁；可选 */
  readonly expectedVersion?: number;
}

export interface FreezePackageResponse {
  readonly packageId: string;
  readonly status: PackageStatus;
  readonly version: number;
  readonly frozenAt: string;
  readonly frozenBy: string;
  readonly idempotentReplay: boolean;
}

// ---------------------------------------------------------------------------
// 依赖注入（repo 抽象）
// ---------------------------------------------------------------------------

export interface PackageRepo {
  findById(packageId: string): Promise<PackageRecord | null>;
  /** 原子冻结：仅当当前状态为 DRAFT 且版本匹配时成功，返回更新后的记录 */
  freeze(
    packageId: string,
    expectedVersion: number,
    frozenAt: string,
    frozenBy: string,
  ): Promise<PackageRecord | null>;
  /** 幂等记录查询：返回该幂等键已产生的响应 */
  findIdempotentResult(idempotencyKey: string): Promise<FreezePackageResponse | null>;
  /** 保存幂等记录 */
  saveIdempotentResult(idempotencyKey: string, result: FreezePackageResponse): Promise<void>;
}

export interface FreezePackageDeps {
  readonly repo: PackageRepo;
  /** 时钟，默认 new Date().toISOString */
  readonly now?: () => string;
  /** id 生成器，默认 randomUUID（两边都是函数，类型一致） */
  readonly newId?: () => string;
}

// ---------------------------------------------------------------------------
// 入参校验
// ---------------------------------------------------------------------------

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * 运行时校验：强类型入参只做判空与字段类型检查，不改变静态类型。
 * 返回规范化后的请求对象。
 */
export function validateFreezePackageRequest(input: unknown): FreezePackageRequest {
  if (input == null || typeof input !== 'object') {
    throw new FreezePackageError(
      FreezePackageErrorCode.INVALID_ARGUMENT,
      'request body must be an object',
    );
  }

  const raw = input as Record<string, unknown>;

  const packageId = raw['packageId'];
  const customerId = raw['customerId'];
  const confirmationId = raw['confirmationId'];
  const operatorId = raw['operatorId'];
  const idempotencyKey = raw['idempotencyKey'];
  const expectedVersionRaw = raw['expectedVersion'];

  if (!isNonEmptyString(packageId)) {
    throw new FreezePackageError(
      FreezePackageErrorCode.INVALID_ARGUMENT,
      'packageId is required and must be a non-empty string',
      { field: 'packageId' },
    );
  }
  if (!isNonEmptyString(customerId)) {
    throw new FreezePackageError(
      FreezePackageErrorCode.INVALID_ARGUMENT,
      'customerId is required and must be a non-empty string',
      { field: 'customerId' },
    );
  }
  if (!isNonEmptyString(confirmationId)) {
    throw new FreezePackageError(
      FreezePackageErrorCode.INVALID_ARGUMENT,
      'confirmationId is required and must be a non-empty string',
      { field: 'confirmationId' },
    );
  }
  if (!isNonEmptyString(operatorId)) {
    throw new FreezePackageError(
      FreezePackageErrorCode.INVALID_ARGUMENT,
      'operatorId is required and must be a non-empty string',
      { field: 'operatorId' },
    );
  }
  if (!isNonEmptyString(idempotencyKey)) {
    throw new FreezePackageError(
      FreezePackageErrorCode.INVALID_ARGUMENT,
      'idempotencyKey is required and must be a non-empty string',
      { field: 'idempotencyKey' },
    );
  }

  let expectedVersion: number | undefined;
  if (expectedVersionRaw !== undefined && expectedVersionRaw !== null) {
    if (
      typeof expectedVersionRaw !== 'number' ||
      !Number.isInteger(expectedVersionRaw) ||
      expectedVersionRaw < 0
    ) {
      throw new FreezePackageError(
        FreezePackageErrorCode.INVALID_ARGUMENT,
        'expectedVersion must be a non-negative integer when provided',
        { field: 'expectedVersion' },
      );
    }
    expectedVersion = expectedVersionRaw;
  }

  const req: FreezePackageRequest = {
    packageId: packageId.trim(),
    customerId: customerId.trim(),
    confirmationId: confirmationId.trim(),
    operatorId: operatorId.trim(),
    idempotencyKey: idempotencyKey.trim(),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  };
  return req;
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

export class FreezePackageService {
  private readonly repo: PackageRepo;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(deps: FreezePackageDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.newId = deps.newId ?? randomUUID;
  }

  async freezePackage(req: FreezePackageRequest): Promise<FreezePackageResponse> {
    // 1) 幂等：先查幂等记录
    const replay = await this.repo.findIdempotentResult(req.idempotencyKey);
    if (replay !== null) {
      return { ...replay, idempotentReplay: true };
    }

    // 2) 加载包记录
    const record = await this.repo.findById(req.packageId);
    if (record === null) {
      throw new FreezePackageError(
        FreezePackageErrorCode.NOT_FOUND,
        `package not found: ${req.packageId}`,
        { packageId: req.packageId },
      );
    }

    // 3) 归属校验
    if (record.customerId !== req.customerId) {
      throw new FreezePackageError(
        FreezePackageErrorCode.CONFLICT,
        'package does not belong to the given customer',
        { packageId: req.packageId, customerId: req.customerId },
      );
    }
    if (record.confirmationId !== req.confirmationId) {
      throw new FreezePackageError(
        FreezePackageErrorCode.CONFLICT,
        'package does not belong to the given confirmation',
        { packageId: req.packageId, confirmationId: req.confirmationId },
      );
    }

    // 4) 已冻结：直接返回当前状态（幂等语义）
    if (record.status === 'FROZEN') {
      const frozenAt = record.frozenAt ?? this.now();
      const frozenBy = record.frozenBy ?? req.operatorId;
      const result: FreezePackageResponse = {
        packageId: record.packageId,
        status: 'FROZEN',
        version: record.version,
        frozenAt,
        frozenBy,
        idempotentReplay: true,
      };
      await this.repo.saveIdempotentResult(req.idempotencyKey, result);
      return result;
    }

    // 5) 乐观锁版本校验
    const expectedVersion = req.expectedVersion ?? record.version;
    if (expectedVersion !== record.version) {
      throw new FreezePackageError(
        FreezePackageErrorCode.CONFLICT,
        'version mismatch, package has been modified',
        { expectedVersion, actualVersion: record.version },
      );
    }

    // 6) 原子冻结
    const frozenAt = this.now();
    const updated = await this.repo.freeze(
      record.packageId,
      expectedVersion,
      frozenAt,
      req.operatorId,
    );
    if (updated === null) {
      throw new FreezePackageError(
        FreezePackageErrorCode.CONFLICT,
        'failed to freeze package, concurrent modification detected',
        { packageId: record.packageId },
      );
    }

    const result: FreezePackageResponse = {
      packageId: updated.packageId,
      status: updated.status,
      version: updated.version,
      frozenAt: updated.frozenAt ?? frozenAt,
      frozenBy: updated.frozenBy ?? req.operatorId,
      idempotentReplay: false,
    };

    await this.repo.saveIdempotentResult(req.idempotencyKey, result);
    return result;
  }
}

// ---------------------------------------------------------------------------
// handler
// ---------------------------------------------------------------------------

export interface HandlerResult {
  readonly ok: boolean;
  readonly status: number;
  readonly body: FreezePackageResponse | { code: string; message: string; details?: Record<string, unknown> };
}

export interface FreezePackageHandler {
  handle(input: unknown): Promise<HandlerResult>;
}

export function createFreezePackageHandler(deps: FreezePackageDeps): FreezePackageHandler {
  const service = new FreezePackageService(deps);

  return {
    async handle(input: unknown): Promise<HandlerResult> {
      try {
        const req = validateFreezePackageRequest(input);
        const resp = await service.freezePackage(req);
        return { ok: true, status: 200, body: resp };
      } catch (err: unknown) {
        if (isFreezePackageError(err)) {
          const status = statusForCode(err.code);
          return {
            ok: false,
            status,
            body: {
              code: err.code,
              message: err.message,
              ...(err.details !== undefined ? { details: err.details } : {}),
            },
          };
        }
        const message = err instanceof Error ? err.message : 'unknown error';
        return {
          ok: false,
          status: 500,
          body: { code: FreezePackageErrorCode.INTERNAL, message },
        };
      }
    },
  };
}

function statusForCode(code: FreezePackageErrorCode): number {
  switch (code) {
    case FreezePackageErrorCode.INVALID_ARGUMENT:
      return 400;
    case FreezePackageErrorCode.NOT_FOUND:
      return 404;
    case FreezePackageErrorCode.ALREADY_FROZEN:
    case FreezePackageErrorCode.CONFLICT:
      return 409;
    case FreezePackageErrorCode.INTERNAL:
    default:
      return 500;
  }
}

// ---------------------------------------------------------------------------
// 内存 repo（供测试与本地运行；生产由 DDL 层实现替换）
// ---------------------------------------------------------------------------

export class InMemoryPackageRepo implements PackageRepo {
  private readonly packages = new Map<string, PackageRecord>();
  private readonly idempotent = new Map<string, FreezePackageResponse>();

  seed(record: PackageRecord): void {
    this.packages.set(record.packageId, { ...record });
  }

  async findById(packageId: string): Promise<PackageRecord | null> {
    const found = this.packages.get(packageId);
    return found === undefined ? null : { ...found };
  }

  async freeze(
    packageId: string,
    expectedVersion: number,
    frozenAt: string,
    frozenBy: string,
  ): Promise<PackageRecord | null> {
    const current = this.packages.get(packageId);
    if (current === undefined) {
      return null;
    }
    if (current.status !== 'DRAFT' || current.version !== expectedVersion) {
      return null;
    }
    const updated: PackageRecord = {
      ...current,
      status: 'FROZEN',
      version: current.version + 1,
      frozenAt,
      frozenBy,
    };
    this.packages.set(packageId, updated);
    return { ...updated };
  }

  async findIdempotentResult(idempotencyKey: string): Promise<FreezePackageResponse | null> {
    const found = this.idempotent.get(idempotencyKey);
    return found === undefined ? null : { ...found };
  }

  async saveIdempotentResult(
    idempotencyKey: string,
    result: FreezePackageResponse,
  ): Promise<void> {
    this.idempotent.set(idempotencyKey, { ...result });
  }
}
