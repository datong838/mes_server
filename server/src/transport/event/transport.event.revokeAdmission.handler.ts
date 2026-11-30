import { randomUUID } from 'node:crypto';

/**
 * transport.event.revokeAdmission
 *
 * 撤销一条运输事件的准入（admission）。
 * 分层：handler（校验 + 编排） / service（业务） / repo（数据访问）
 * 全部合并在本文件内，但职责边界清晰。
 */

export type RevokeAdmissionRequest = {
  eventId: string;
  reason: string;
  operatorId: string;
  idempotencyKey?: string;
};

export type RevokeAdmissionResponse = {
  eventId: string;
  admissionStatus: 'REVOKED';
  revokedAt: string;
  reason: string;
  operatorId: string;
};

export type TransportEventRecord = {
  eventId: string;
  admissionStatus: 'PENDING' | 'ADMITTED' | 'REVOKED';
  revokedAt: string | null;
  reason: string | null;
  operatorId: string | null;
  idempotencyKey: string | null;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'EVENT_NOT_FOUND'
  | 'ALREADY_REVOKED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export type HandlerError = {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
};

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** 泛型化类型守卫：入参类型必须泛型化，避免收窄失败。 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

/** 数据访问层接口（repo）。 */
export interface TransportEventRepo {
  findById(eventId: string): Promise<TransportEventRecord | null>;
  findByIdempotencyKey(key: string): Promise<TransportEventRecord | null>;
  save(record: TransportEventRecord): Promise<void>;
}

/** 内存实现，供测试与本地运行使用。 */
export class InMemoryTransportEventRepo implements TransportEventRepo {
  private readonly store = new Map<string, TransportEventRecord>();

  constructor(seed: TransportEventRecord[] = []) {
    for (const rec of seed) {
      this.store.set(rec.eventId, { ...rec });
    }
  }

  async findById(eventId: string): Promise<TransportEventRecord | null> {
    const rec = this.store.get(eventId);
    return rec ? { ...rec } : null;
  }

  async findByIdempotencyKey(key: string): Promise<TransportEventRecord | null> {
    for (const rec of this.store.values()) {
      if (rec.idempotencyKey === key) {
        return { ...rec };
      }
    }
    return null;
  }

  async save(record: TransportEventRecord): Promise<void> {
    this.store.set(record.eventId, { ...record });
  }
}

export type Clock = () => Date;

export type HandlerDeps = {
  repo: TransportEventRepo;
  now?: Clock;
  newId?: () => string;
};

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<RevokeAdmissionRequest> {
  if (input == null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.eventId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'eventId is required', details: { field: 'eventId' } },
    };
  }
  if (!isNonEmptyString(raw.reason)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'reason is required', details: { field: 'reason' } },
    };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } },
    };
  }
  if (raw.idempotencyKey != null && !isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a non-empty string when provided',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  const req: RevokeAdmissionRequest = {
    eventId: raw.eventId.trim(),
    reason: raw.reason.trim(),
    operatorId: raw.operatorId.trim(),
  };
  if (isNonEmptyString(raw.idempotencyKey)) {
    req.idempotencyKey = raw.idempotencyKey.trim();
  }
  return { ok: true, data: req };
}

function toResponse(record: TransportEventRecord): RevokeAdmissionResponse {
  return {
    eventId: record.eventId,
    admissionStatus: 'REVOKED',
    revokedAt: record.revokedAt ?? new Date(0).toISOString(),
    reason: record.reason ?? '',
    operatorId: record.operatorId ?? '',
  };
}

/** service：业务逻辑。 */
export async function revokeAdmissionService(
  req: RevokeAdmissionRequest,
  deps: HandlerDeps,
): Promise<HandlerResult<RevokeAdmissionResponse>> {
  const now: Clock = deps.now ?? (() => new Date());
  const newId: () => string = deps.newId ?? (() => randomUUID());
  void newId;

  if (req.idempotencyKey != null) {
    const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing != null) {
      if (existing.eventId !== req.eventId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different event',
            details: { idempotencyKey: req.idempotencyKey, eventId: existing.eventId },
          },
        };
      }
      // 幂等重放：返回既有结果
      return { ok: true, data: toResponse(existing) };
    }
  }

  const record = await deps.repo.findById(req.eventId);
  if (record == null) {
    return {
      ok: false,
      error: { code: 'EVENT_NOT_FOUND', message: 'transport event not found', details: { eventId: req.eventId } },
    };
  }

  if (record.admissionStatus === 'REVOKED') {
    if (req.idempotencyKey != null && record.idempotencyKey === req.idempotencyKey) {
      return { ok: true, data: toResponse(record) };
    }
    return {
      ok: false,
      error: {
        code: 'ALREADY_REVOKED',
        message: 'admission already revoked',
        details: { eventId: req.eventId },
      },
    };
  }

  const revokedAt = now().toISOString();
  const updated: TransportEventRecord = {
    ...record,
    admissionStatus: 'REVOKED',
    revokedAt,
    reason: req.reason,
    operatorId: req.operatorId,
    idempotencyKey: req.idempotencyKey ?? record.idempotencyKey,
  };
  await deps.repo.save(updated);
  return { ok: true, data: toResponse(updated) };
}

/** handler：入参校验 + 编排。 */
export async function revokeAdmissionHandler(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RevokeAdmissionResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await revokeAdmissionService(validated.data, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export const apiId = 'transport.event.revokeAdmission';
