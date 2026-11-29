/**
 * mold.restoreQualified —— 模具恢复合格状态
 *
 * 模块: M-mold / 域: mold
 * 契约(只读):
 *   request  -> urn:mrpmes:normal407:mold.restoreQualified.request
 *   response -> urn:mrpmes:normal407:mold.restoreQualified.response
 *
 * 分层约定(本卡 write_set 仅允许单文件，故三层合并在本文件内，职责边界清晰):
 *   - handler: 入参校验 + 编排 + 错误码映射
 *   - service: 幂等判定、状态机与合格准入业务规则
 *   - repo:   模具与幂等记录的存储访问(内存实现，可替换)
 */

import { createHash } from 'node:crypto';

/** 契约冻结的 schemaVersion 常量 */
export const SCHEMA_VERSION = 'u21-normal-consumer.design.1' as const;

export const ERROR_CODES = [
  'INVALID_ARGUMENT',
  'UNSUPPORTED_SCHEMA_VERSION',
  'MOLD_NOT_FOUND',
  'MOLD_STATUS_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'ADMISSION_REJECTED',
  'ADMISSION_MISMATCH',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export type MoldStatus = 'QUALIFIED' | 'UNQUALIFIED' | 'MAINTENANCE' | 'SCRAPPED';

/** 对应 baseRequest: urn:mrpmes:u22:custody396:mold.restoreQualified.request */
export interface RestoreQualifiedBaseRequest {
  readonly moldId: string;
  readonly operatorId: string;
  readonly restoreReason: string;
  readonly idempotencyKey: string;
  readonly requestedAt?: string;
}

/** 对应 normalQualityAdmission: urn:mrpmes:normal407:consumer.admission */
export interface NormalQualityAdmission {
  readonly admissionId: string;
  readonly moldId: string;
  readonly inspectorId: string;
  readonly qualityGate: string;
  readonly passed: boolean;
  readonly admittedAt: string;
}

export interface RestoreQualifiedRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly baseRequest: RestoreQualifiedBaseRequest;
  readonly normalQualityAdmission: NormalQualityAdmission;
}

/** 对应 baseResult: urn:mrpmes:u22:custody396:mold.restoreQualified.response */
export interface RestoreQualifiedBaseResult {
  readonly moldId: string;
  readonly previousStatus: MoldStatus;
  readonly currentStatus: MoldStatus;
  readonly restored: boolean;
  readonly appliedAt: string;
}

/** 对应 normalQualityResult: urn:mrpmes:normal407:consumer.result */
export interface NormalQualityResult {
  readonly admissionId: string;
  readonly admitted: boolean;
  readonly decisionCode: string;
  readonly decidedAt: string;
}

export interface RestoreQualifiedResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly baseResult: RestoreQualifiedBaseResult;
  readonly normalQualityResult: NormalQualityResult;
}

/* ------------------------------------------------------------------ */
/* 统一结果与错误                                                       */
/* ------------------------------------------------------------------ */

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

/** 入参校验失败（内部异常，handler 统一映射为 INVALID_ARGUMENT） */
export class ValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = 'ValidationError';
    this.field = field;
  }
}

/** schemaVersion 不匹配（映射为 UNSUPPORTED_SCHEMA_VERSION） */
export class UnsupportedSchemaVersionError extends Error {
  readonly received: string;

  constructor(received: string) {
    super(`schemaVersion must be "${SCHEMA_VERSION}", received "${received}"`);
    this.name = 'UnsupportedSchemaVersionError';
    this.received = received;
  }
}

function fail(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): HandlerResult<never> {
  const error: HandlerError = details === undefined ? { code, message } : { code, message, details };
  return { ok: false, error };
}

/* ------------------------------------------------------------------ */
/* repo 层：模具 + 幂等记录                                             */
/* ------------------------------------------------------------------ */

export interface MoldRecord {
  readonly moldId: string;
  readonly status: MoldStatus;
  readonly version: number;
  readonly updatedAt: string;
}

export interface IdempotencyRecord {
  readonly key: string;
  readonly fingerprint: string;
  readonly response: RestoreQualifiedResponse;
}

export interface MoldRestoreQualifiedRepo {
  findMold(moldId: string): Promise<MoldRecord | undefined>;
  saveMold(record: MoldRecord): Promise<void>;
  findIdempotency(key: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryMoldRestoreQualifiedRepo implements MoldRestoreQualifiedRepo {
  private readonly molds = new Map<string, MoldRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  constructor(seed: readonly MoldRecord[] = []) {
    for (const record of seed) {
      this.molds.set(record.moldId, { ...record });
    }
  }

  async findMold(moldId: string): Promise<MoldRecord | undefined> {
    const found = this.molds.get(moldId);
    return found === undefined ? undefined : { ...found };
  }

  async saveMold(record: MoldRecord): Promise<void> {
    this.molds.set(record.moldId, { ...record });
  }

  async findIdempotency(key: string): Promise<IdempotencyRecord | undefined> {
    const found = this.idempotency.get(key);
    return found === undefined ? undefined : { ...found };
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.key, { ...record });
  }
}

/* ------------------------------------------------------------------ */
/* 入参校验                                                            */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ValidationError(field, 'must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(field, 'must be a non-empty string');
  }
  return trimmed;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ValidationError(field, 'must be a boolean');
  }
  return value;
}

function parseIsoTimestamp(value: unknown, field: string): string {
  const raw = requireNonEmptyString(value, field);
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new ValidationError(field, 'must be a valid ISO-8601 timestamp');
  }
  return new Date(ms).toISOString();
}

function parseRequest(input: unknown): RestoreQualifiedRequest {
  if (!isPlainObject(input)) {
    throw new ValidationError('$', 'request body must be a plain JSON object');
  }

  const rawVersion = input['schemaVersion'];
  if (typeof rawVersion !== 'string') {
    throw new ValidationError('schemaVersion', 'must be a string');
  }
  if (rawVersion !== SCHEMA_VERSION) {
    throw new UnsupportedSchemaVersionError(rawVersion);
  }

  const rawBase = input['baseRequest'];
  if (!isPlainObject(rawBase)) {
    throw new ValidationError('baseRequest', 'must be a plain object');
  }

  const rawAdmission = input['normalQualityAdmission'];
  if (!isPlainObject(rawAdmission)) {
    throw new ValidationError('normalQualityAdmission', 'must be a plain object');
  }

  const rawRequestedAt = rawBase['requestedAt'];
  const baseRequest: RestoreQualifiedBaseRequest = {
    moldId: requireNonEmptyString(rawBase['moldId'], 'baseRequest.moldId'),
    operatorId: requireNonEmptyString(rawBase['operatorId'], 'baseRequest.operatorId'),
    restoreReason: requireNonEmptyString(rawBase['restoreReason'], 'baseRequest.restoreReason'),
    idempotencyKey: requireNonEmptyString(rawBase['idempotencyKey'], 'baseRequest.idempotencyKey'),
    ...(rawRequestedAt === undefined
      ? {}
      : { requestedAt: parseIsoTimestamp(rawRequestedAt, 'baseRequest.requestedAt') }),
  };

  const normalQualityAdmission: NormalQualityAdmission = {
    admissionId: requireNonEmptyString(
      rawAdmission['admissionId'],
      'normalQualityAdmission.admissionId',
    ),
    moldId: requireNonEmptyString(rawAdmission['moldId'], 'normalQualityAdmission.moldId'),
    inspectorId: requireNonEmptyString(
      rawAdmission['inspectorId'],
      'normalQualityAdmission.inspectorId',
    ),
    qualityGate: requireNonEmptyString(
      rawAdmission['qualityGate'],
      'normalQualityAdmission.qualityGate',
    ),
    passed: requireBoolean(rawAdmission['passed'], 'normalQualityAdmission.passed'),
    admittedAt: parseIsoTimestamp(rawAdmission['admittedAt'], 'normalQualityAdmission.admittedAt'),
  };

  return { schemaVersion: SCHEMA_VERSION, baseRequest, normalQualityAdmission };
}

/* ------------------------------------------------------------------ */
/* 幂等指纹                                                            */
/* ------------------------------------------------------------------ */

function fingerprintOf(request: RestoreQualifiedRequest): string {
  const canonical = JSON.stringify({
    schemaVersion: request.schemaVersion,
    baseRequest: {
      moldId: request.baseRequest.moldId,
      operatorId: request.baseRequest.operatorId,
      restoreReason: request.baseRequest.restoreReason,
      idempotencyKey: request.baseRequest.idempotencyKey,
      requestedAt: request.baseRequest.requestedAt ?? null,
    },
    normalQualityAdmission: {
      admissionId: request.normalQualityAdmission.admissionId,
      moldId: request.normalQualityAdmission.moldId,
      inspectorId: request.normalQualityAdmission.inspectorId,
      qualityGate: request.normalQualityAdmission.qualityGate,
      passed: request.normalQualityAdmission.passed,
      admittedAt: request.normalQualityAdmission.admittedAt,
    },
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ */
/* handler 依赖                                                        */
/* ------------------------------------------------------------------ */

export interface MoldRestoreQualifiedDeps {
  readonly repo: MoldRestoreQualifiedRepo;
  /** 可注入的时钟，便于测试；缺省为系统时间 */
  readonly now?: () => Date;
}

const defaultNow = (): Date => new Date();

/* ------------------------------------------------------------------ */
/* handler 入口                                                        */
/* ------------------------------------------------------------------ */

export async function restoreQualified(
  input: unknown,
  deps: MoldRestoreQualifiedDeps,
): Promise<HandlerResult<RestoreQualifiedResponse>> {
  let request: RestoreQualifiedRequest;
  try {
    request = parseRequest(input);
  } catch (error) {
    if (error instanceof UnsupportedSchemaVersionError) {
      return fail('UNSUPPORTED_SCHEMA_VERSION', error.message, { received: error.received });
    }
    if (error instanceof ValidationError) {
      return fail('INVALID_ARGUMENT', error.message, { field: error.field });
    }
    return fail('INTERNAL_ERROR', error instanceof Error ? error.message : 'unknown error');
  }

  const { repo } = deps;
  const now = deps.now ?? defaultNow;
  const { baseRequest, normalQualityAdmission } = request;
  const idempotencyKey = baseRequest.idempotencyKey;
  const fingerprint = fingerprintOf(request);

  /* service: 幂等重放 / 冲突 */
  const cached = await repo.findIdempotency(idempotencyKey);
  if (cached !== undefined) {
    if (cached.fingerprint !== fingerprint) {
      return fail(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${idempotencyKey}" was already used with a different payload`,
        { idempotencyKey },
      );
    }
    return { ok: true, value: cached.response };
  }

  /* service: 合格准入前置校验 */
  if (normalQualityAdmission.moldId !== baseRequest.moldId) {
    return fail(
      'ADMISSION_MISMATCH',
      'normalQualityAdmission.moldId must equal baseRequest.moldId',
      { moldId: baseRequest.moldId, admissionMoldId: normalQualityAdmission.moldId },
    );
  }
  if (!normalQualityAdmission.passed) {
    return fail(
      'ADMISSION_REJECTED',
      'normalQualityAdmission.passed is false, mold cannot be restored to qualified',
      { admissionId: normalQualityAdmission.admissionId },
    );
  }

  /* service: 模具状态机 */
  const mold = await repo.findMold(baseRequest.moldId);
  if (mold === undefined) {
    return fail('MOLD_NOT_FOUND', `mold "${baseRequest.moldId}" not found`, {
      moldId: baseRequest.moldId,
    });
  }
  if (mold.status === 'SCRAPPED') {
    return fail('MOLD_STATUS_CONFLICT', `mold "${mold.moldId}" is scrapped and cannot be restored`, {
      moldId: mold.moldId,
      status: mold.status,
    });
  }

  const appliedAt = now().toISOString();
  const previousStatus = mold.status;
  const restored = previousStatus !== 'QUALIFIED';
  const currentStatus: MoldStatus = 'QUALIFIED';

  await repo.saveMold({
    moldId: mold.moldId,
    status: currentStatus,
    version: restored ? mold.version + 1 : mold.version,
    updatedAt: appliedAt,
  });

  const response: RestoreQualifiedResponse = {
    schemaVersion: SCHEMA_VERSION,
    baseResult: {
      moldId: mold.moldId,
      previousStatus,
      currentStatus,
      restored,
      appliedAt,
    },
    normalQualityResult: {
      admissionId: normalQualityAdmission.admissionId,
      admitted: true,
      decisionCode: restored ? 'RESTORED_QUALIFIED' : 'ALREADY_QUALIFIED',
      decidedAt: appliedAt,
    },
  };

  await repo.saveIdempotency({ key: idempotencyKey, fingerprint, response });

  return { ok: true, value: response };
}

export default restoreQualified;
