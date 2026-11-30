import { randomUUID } from 'node:crypto';

/**
 * access.emergency.request
 *
 * 紧急访问（break-glass）申请。分层：handler（校验+编排） / service（业务） / repo（数据访问）。
 * 由于本卡只允许写单文件，三层以类/函数形式合并在本文件内，但职责边界清晰。
 */

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export type EmergencyScope = 'read' | 'write' | 'admin';

export interface EmergencyRequestInput {
  /** 申请人主体 ID（必填） */
  requesterId: string;
  /** 目标资源 ID（必填） */
  resourceId: string;
  /** 申请权限范围 */
  scope: EmergencyScope;
  /** 申请理由，至少 10 字符 */
  reason: string;
  /** 紧急访问有效期（秒），1..3600 */
  ttlSeconds: number;
  /** 幂等键，客户端生成，重复提交返回同一结果 */
  idempotencyKey: string;
}

export interface EmergencyRequestRecord {
  requestId: string;
  requesterId: string;
  resourceId: string;
  scope: EmergencyScope;
  reason: string;
  ttlSeconds: number;
  idempotencyKey: string;
  status: 'pending';
  createdAt: string;
  expiresAt: string;
}

export interface EmergencyRequestResult {
  requestId: string;
  status: 'pending';
  createdAt: string;
  expiresAt: string;
  /** 是否为幂等重放（true 表示命中已有记录） */
  replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'OUT_OF_RANGE'
  | 'CONFLICT_IDEMPOTENCY';

export class EmergencyRequestError extends Error {
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'EmergencyRequestError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

// ---------------------------------------------------------------------------
// Repo 层：数据访问（内存实现，接口稳定，可替换为真实 DB）
// ---------------------------------------------------------------------------

export interface EmergencyRequestRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<EmergencyRequestRecord | undefined>;
  insert(record: EmergencyRequestRecord): Promise<void>;
}

export class InMemoryEmergencyRequestRepo implements EmergencyRequestRepo {
  private readonly byIdempotencyKey = new Map<string, EmergencyRequestRecord>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<EmergencyRequestRecord | undefined> {
    return this.byIdempotencyKey.get(idempotencyKey);
  }

  async insert(record: EmergencyRequestRecord): Promise<void> {
    if (this.byIdempotencyKey.has(record.idempotencyKey)) {
      throw new EmergencyRequestError('CONFLICT_IDEMPOTENCY', 'idempotency key already exists', {
        idempotencyKey: record.idempotencyKey,
      });
    }
    this.byIdempotencyKey.set(record.idempotencyKey, record);
  }
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

const SCOPES: readonly EmergencyScope[] = ['read', 'write', 'admin'];
const MIN_TTL_SECONDS = 1;
const MAX_TTL_SECONDS = 3600;
const MIN_REASON_LENGTH = 10;
const MAX_REASON_LENGTH = 2000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function requireString(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (!isNonEmptyString(value)) {
    throw new EmergencyRequestError('MISSING_FIELD', `field '${field}' is required and must be a non-empty string`, {
      field,
    });
  }
  return value.trim();
}

export function validateInput(raw: unknown): EmergencyRequestInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new EmergencyRequestError('INVALID_ARGUMENT', 'request payload must be an object');
  }
  const obj = raw as Record<string, unknown>;

  const requesterId = requireString(obj, 'requesterId');
  const resourceId = requireString(obj, 'resourceId');
  const idempotencyKey = requireString(obj, 'idempotencyKey');
  const reason = requireString(obj, 'reason');

  if (reason.length < MIN_REASON_LENGTH || reason.length > MAX_REASON_LENGTH) {
    throw new EmergencyRequestError(
      'OUT_OF_RANGE',
      `field 'reason' length must be between ${MIN_REASON_LENGTH} and ${MAX_REASON_LENGTH}`,
      { field: 'reason', min: MIN_REASON_LENGTH, max: MAX_REASON_LENGTH },
    );
  }

  const scopeRaw = obj['scope'];
  if (typeof scopeRaw !== 'string' || !SCOPES.includes(scopeRaw as EmergencyScope)) {
    throw new EmergencyRequestError('INVALID_ARGUMENT', `field 'scope' must be one of ${SCOPES.join(', ')}`, {
      field: 'scope',
    });
  }
  const scope = scopeRaw as EmergencyScope;

  const ttlRaw = obj['ttlSeconds'];
  if (typeof ttlRaw !== 'number' || !Number.isInteger(ttlRaw)) {
    throw new EmergencyRequestError('INVALID_ARGUMENT', "field 'ttlSeconds' must be an integer", {
      field: 'ttlSeconds',
    });
  }
  if (ttlRaw < MIN_TTL_SECONDS || ttlRaw > MAX_TTL_SECONDS) {
    throw new EmergencyRequestError(
      'OUT_OF_RANGE',
      `field 'ttlSeconds' must be between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}`,
      { field: 'ttlSeconds', min: MIN_TTL_SECONDS, max: MAX_TTL_SECONDS },
    );
  }

  return {
    requesterId,
    resourceId,
    scope,
    reason,
    ttlSeconds: ttlRaw,
    idempotencyKey,
  };
}

// ---------------------------------------------------------------------------
// Service 层：业务逻辑
// ---------------------------------------------------------------------------

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export class EmergencyRequestService {
  constructor(
    private readonly repo: EmergencyRequestRepo,
    private readonly clock: Clock = systemClock,
  ) {}

  async request(input: EmergencyRequestInput): Promise<EmergencyRequestResult> {
    const existing = await this.repo.findByIdempotencyKey(input.idempotencyKey);
    if (existing !== undefined) {
      return {
        requestId: existing.requestId,
        status: existing.status,
        createdAt: existing.createdAt,
        expiresAt: existing.expiresAt,
        replayed: true,
      };
    }

    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);

    const record: EmergencyRequestRecord = {
      requestId: randomUUID(),
      requesterId: input.requesterId,
      resourceId: input.resourceId,
      scope: input.scope,
      reason: input.reason,
      ttlSeconds: input.ttlSeconds,
      idempotencyKey: input.idempotencyKey,
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    await this.repo.insert(record);

    return {
      requestId: record.requestId,
      status: record.status,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      replayed: false,
    };
  }
}

// ---------------------------------------------------------------------------
// Handler 层：入参校验 + 编排 + 错误码映射
// ---------------------------------------------------------------------------

export interface HandlerResponse {
  ok: boolean;
  data?: EmergencyRequestResult;
  error?: { code: ErrorCode; message: string; details?: Record<string, unknown> };
}

export class EmergencyRequestHandler {
  constructor(private readonly service: EmergencyRequestService) {}

  async handle(raw: unknown): Promise<HandlerResponse> {
    try {
      const input = validateInput(raw);
      const data = await this.service.request(input);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof EmergencyRequestError) {
        const error: HandlerResponse['error'] = { code: err.code, message: err.message };
        if (err.details !== undefined) {
          error.details = err.details;
        }
        return { ok: false, error };
      }
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: err instanceof Error ? err.message : 'unknown error' },
      };
    }
  }
}

export function createEmergencyRequestHandler(
  repo: EmergencyRequestRepo = new InMemoryEmergencyRequestRepo(),
  clock: Clock = systemClock,
): EmergencyRequestHandler {
  return new EmergencyRequestHandler(new EmergencyRequestService(repo, clock));
}
