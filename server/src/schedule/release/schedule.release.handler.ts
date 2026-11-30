import { randomUUID } from 'node:crypto';

/**
 * schedule.release
 *
 * 释放（取消）一条已排定的 schedule 记录。
 * 分层：handler（校验 + 编排） / service（业务） / repo（数据访问）
 * 全部合并在本文件内，但职责边界清晰。
 */

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------

export const ScheduleReleaseErrorCode = {
  INVALID_REQUEST: 'SCHEDULE_RELEASE_INVALID_REQUEST',
  NOT_FOUND: 'SCHEDULE_RELEASE_NOT_FOUND',
  ALREADY_RELEASED: 'SCHEDULE_RELEASE_ALREADY_RELEASED',
  CONFLICT: 'SCHEDULE_RELEASE_CONFLICT',
  INTERNAL: 'SCHEDULE_RELEASE_INTERNAL',
} as const;

export type ScheduleReleaseErrorCode =
  (typeof ScheduleReleaseErrorCode)[keyof typeof ScheduleReleaseErrorCode];

export interface ScheduleReleaseError {
  code: ScheduleReleaseErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export function isScheduleReleaseError<T>(
  value: T | ScheduleReleaseError,
): value is ScheduleReleaseError {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as { code?: unknown; message?: unknown };
  return (
    typeof candidate.code === 'string' &&
    typeof candidate.message === 'string' &&
    (Object.values(ScheduleReleaseErrorCode) as string[]).includes(candidate.code)
  );
}

// ---------------------------------------------------------------------------
// 领域模型
// ---------------------------------------------------------------------------

export type ScheduleStatus = 'scheduled' | 'released';

export interface ScheduleRecord {
  id: string;
  tenantId: string;
  resourceId: string;
  status: ScheduleStatus;
  scheduledAt: string;
  releasedAt: string | null;
  releaseReason: string | null;
  version: number;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// 请求 / 响应
// ---------------------------------------------------------------------------

export interface ScheduleReleaseRequest {
  tenantId: string;
  scheduleId: string;
  reason?: string;
  /** 幂等键：同一 key 重复提交返回同一结果 */
  idempotencyKey?: string;
  /** 乐观锁版本，可选；提供时需与当前版本一致 */
  expectedVersion?: number;
}

export interface ScheduleReleaseResponse {
  scheduleId: string;
  status: ScheduleStatus;
  releasedAt: string;
  releaseReason: string | null;
  version: number;
  idempotentReplay: boolean;
}

// ---------------------------------------------------------------------------
// 依赖注入
// ---------------------------------------------------------------------------

export interface ScheduleReleaseRepo {
  findById(tenantId: string, scheduleId: string): Promise<ScheduleRecord | null>;
  markReleased(
    tenantId: string,
    scheduleId: string,
    patch: { releasedAt: string; releaseReason: string | null; expectedVersion: number },
  ): Promise<ScheduleRecord | null>;
  findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ScheduleReleaseResponse | null>;
  saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    result: ScheduleReleaseResponse,
  ): Promise<void>;
}

export interface ScheduleReleaseDeps {
  repo: ScheduleReleaseRepo;
  now?: () => Date;
  newId?: () => string;
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): ScheduleReleaseRequest {
  if (input == null || typeof input !== 'object') {
    throw makeError(
      ScheduleReleaseErrorCode.INVALID_REQUEST,
      'request body must be an object',
    );
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    throw makeError(
      ScheduleReleaseErrorCode.INVALID_REQUEST,
      'tenantId is required and must be a non-empty string',
      { field: 'tenantId' },
    );
  }
  if (!isNonEmptyString(raw.scheduleId)) {
    throw makeError(
      ScheduleReleaseErrorCode.INVALID_REQUEST,
      'scheduleId is required and must be a non-empty string',
      { field: 'scheduleId' },
    );
  }
  if (raw.reason !== undefined && raw.reason !== null && typeof raw.reason !== 'string') {
    throw makeError(
      ScheduleReleaseErrorCode.INVALID_REQUEST,
      'reason must be a string when provided',
      { field: 'reason' },
    );
  }
  if (
    raw.idempotencyKey !== undefined &&
    raw.idempotencyKey !== null &&
    !isNonEmptyString(raw.idempotencyKey)
  ) {
    throw makeError(
      ScheduleReleaseErrorCode.INVALID_REQUEST,
      'idempotencyKey must be a non-empty string when provided',
      { field: 'idempotencyKey' },
    );
  }
  if (
    raw.expectedVersion !== undefined &&
    raw.expectedVersion !== null &&
    (typeof raw.expectedVersion !== 'number' ||
      !Number.isInteger(raw.expectedVersion) ||
      raw.expectedVersion < 0)
  ) {
    throw makeError(
      ScheduleReleaseErrorCode.INVALID_REQUEST,
      'expectedVersion must be a non-negative integer when provided',
      { field: 'expectedVersion' },
    );
  }

  const request: ScheduleReleaseRequest = {
    tenantId: raw.tenantId.trim(),
    scheduleId: raw.scheduleId.trim(),
  };
  if (typeof raw.reason === 'string') {
    request.reason = raw.reason;
  }
  if (typeof raw.idempotencyKey === 'string') {
    request.idempotencyKey = raw.idempotencyKey.trim();
  }
  if (typeof raw.expectedVersion === 'number') {
    request.expectedVersion = raw.expectedVersion;
  }
  return request;
}

// ---------------------------------------------------------------------------
// 错误构造
// ---------------------------------------------------------------------------

function makeError(
  code: ScheduleReleaseErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ScheduleReleaseError {
  const err: ScheduleReleaseError = { code, message };
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

export interface ScheduleReleaseService {
  release(input: unknown): Promise<ScheduleReleaseResponse>;
}

export function createScheduleReleaseService(
  deps: ScheduleReleaseDeps,
): ScheduleReleaseService {
  const now: () => Date = deps.now ?? (() => new Date());
  const newId: () => string = deps.newId ?? randomUUID;
  const repo = deps.repo;

  async function release(input: unknown): Promise<ScheduleReleaseResponse> {
    const request = validateRequest(input);

    // 幂等：先查已提交结果
    if (request.idempotencyKey !== undefined) {
      const cached = await repo.findIdempotentResult(
        request.tenantId,
        request.idempotencyKey,
      );
      if (cached !== null) {
        return { ...cached, idempotentReplay: true };
      }
    }

    const record = await repo.findById(request.tenantId, request.scheduleId);
    if (record === null) {
      throw makeError(
        ScheduleReleaseErrorCode.NOT_FOUND,
        `schedule ${request.scheduleId} not found`,
        { scheduleId: request.scheduleId },
      );
    }

    if (record.status === 'released') {
      // 已释放：若带幂等键则视为重复提交，返回既有结果
      if (request.idempotencyKey !== undefined) {
        const replay: ScheduleReleaseResponse = {
          scheduleId: record.id,
          status: record.status,
          releasedAt: record.releasedAt ?? now().toISOString(),
          releaseReason: record.releaseReason,
          version: record.version,
          idempotentReplay: true,
        };
        await repo.saveIdempotentResult(
          request.tenantId,
          request.idempotencyKey,
          replay,
        );
        return replay;
      }
      throw makeError(
        ScheduleReleaseErrorCode.ALREADY_RELEASED,
        `schedule ${request.scheduleId} is already released`,
        { scheduleId: request.scheduleId },
      );
    }

    if (
      request.expectedVersion !== undefined &&
      request.expectedVersion !== record.version
    ) {
      throw makeError(
        ScheduleReleaseErrorCode.CONFLICT,
        `version mismatch: expected ${request.expectedVersion}, actual ${record.version}`,
        { expectedVersion: request.expectedVersion, actualVersion: record.version },
      );
    }

    const releasedAt = now().toISOString();
    const releaseReason = request.reason ?? null;

    const updated = await repo.markReleased(request.tenantId, request.scheduleId, {
      releasedAt,
      releaseReason,
      expectedVersion: record.version,
    });

    if (updated === null) {
      throw makeError(
        ScheduleReleaseErrorCode.CONFLICT,
        `schedule ${request.scheduleId} was modified concurrently`,
        { scheduleId: request.scheduleId },
      );
    }

    const result: ScheduleReleaseResponse = {
      scheduleId: updated.id,
      status: updated.status,
      releasedAt: updated.releasedAt ?? releasedAt,
      releaseReason: updated.releaseReason,
      version: updated.version,
      idempotentReplay: false,
    };

    if (request.idempotencyKey !== undefined) {
      await repo.saveIdempotentResult(
        request.tenantId,
        request.idempotencyKey,
        result,
      );
    }

    // newId 保留用于审计/事件 id 生成，确保依赖注入契约稳定
    void newId;

    return result;
  }

  return { release };
}

// ---------------------------------------------------------------------------
// handler
// ---------------------------------------------------------------------------

export interface ScheduleReleaseHandlerResult {
  ok: boolean;
  status: number;
  body: ScheduleReleaseResponse | ScheduleReleaseError;
}

export interface ScheduleReleaseHandler {
  handle(input: unknown): Promise<ScheduleReleaseHandlerResult>;
}

function statusForError(code: ScheduleReleaseErrorCode): number {
  switch (code) {
    case ScheduleReleaseErrorCode.INVALID_REQUEST:
      return 400;
    case ScheduleReleaseErrorCode.NOT_FOUND:
      return 404;
    case ScheduleReleaseErrorCode.ALREADY_RELEASED:
      return 409;
    case ScheduleReleaseErrorCode.CONFLICT:
      return 409;
    case ScheduleReleaseErrorCode.INTERNAL:
      return 500;
    default:
      return 500;
  }
}

export function createScheduleReleaseHandler(
  deps: ScheduleReleaseDeps,
): ScheduleReleaseHandler {
  const service = createScheduleReleaseService(deps);

  async function handle(input: unknown): Promise<ScheduleReleaseHandlerResult> {
    try {
      const body = await service.release(input);
      return { ok: true, status: 200, body };
    } catch (err) {
      if (isScheduleReleaseError(err)) {
        return { ok: false, status: statusForError(err.code), body: err };
      }
      const internal = makeError(
        ScheduleReleaseErrorCode.INTERNAL,
        err instanceof Error ? err.message : 'unexpected error',
      );
      return { ok: false, status: 500, body: internal };
    }
  }

  return { handle };
}

// ---------------------------------------------------------------------------
// 内存 repo（供测试与本地运行）
// ---------------------------------------------------------------------------

export interface InMemoryScheduleReleaseRepoOptions {
  records?: ScheduleRecord[];
}

export function createInMemoryScheduleReleaseRepo(
  options: InMemoryScheduleReleaseRepoOptions = {},
): ScheduleReleaseRepo {
  const records = new Map<string, ScheduleRecord>();
  const idempotent = new Map<string, ScheduleReleaseResponse>();

  const keyOf = (tenantId: string, scheduleId: string): string =>
    `${tenantId}::${scheduleId}`;
  const idemKeyOf = (tenantId: string, idempotencyKey: string): string =>
    `${tenantId}::${idempotencyKey}`;

  for (const record of options.records ?? []) {
    records.set(keyOf(record.tenantId, record.id), { ...record });
  }

  return {
    async findById(tenantId, scheduleId) {
      const found = records.get(keyOf(tenantId, scheduleId));
      return found === undefined ? null : { ...found };
    },
    async markReleased(tenantId, scheduleId, patch) {
      const current = records.get(keyOf(tenantId, scheduleId));
      if (current === undefined) {
        return null;
      }
      if (current.version !== patch.expectedVersion) {
        return null;
      }
      const updated: ScheduleRecord = {
        ...current,
        status: 'released',
        releasedAt: patch.releasedAt,
        releaseReason: patch.releaseReason,
        version: current.version + 1,
        updatedAt: patch.releasedAt,
      };
      records.set(keyOf(tenantId, scheduleId), updated);
      return { ...updated };
    },
    async findIdempotentResult(tenantId, idempotencyKey) {
      const found = idempotent.get(idemKeyOf(tenantId, idempotencyKey));
      return found === undefined ? null : { ...found };
    },
    async saveIdempotentResult(tenantId, idempotencyKey, result) {
      idempotent.set(idemKeyOf(tenantId, idempotencyKey), { ...result });
    },
  };
}
