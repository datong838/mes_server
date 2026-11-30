import { randomUUID } from 'node:crypto';

export type NoticeStatus = 'closed' | 'reopened';

export interface ClosedNoticeRecord {
  noticeId: string;
  tenantId: string;
  deliveryId: string;
  status: NoticeStatus;
  closedAt: string;
  reopenedAt: string | null;
  reopenReason: string | null;
  version: number;
}

export interface ReopenClosedNoticeRequest {
  tenantId: string;
  noticeId: string;
  operatorId: string;
  reason: string;
  idempotencyKey: string;
}

export interface ReopenClosedNoticeResponse {
  noticeId: string;
  status: NoticeStatus;
  reopenedAt: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOTICE_NOT_FOUND'
  | 'NOTICE_NOT_CLOSED'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface NoticeRepo {
  findById(tenantId: string, noticeId: string): Promise<ClosedNoticeRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ClosedNoticeRecord | null>;
  saveReopen(
    record: ClosedNoticeRecord,
    idempotencyKey: string,
    operatorId: string,
  ): Promise<ClosedNoticeRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: NoticeRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const MAX_REASON_LENGTH = 500;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): HandlerResult<ReopenClosedNoticeRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const fields: Array<keyof ReopenClosedNoticeRequest> = [
    'tenantId',
    'noticeId',
    'operatorId',
    'reason',
    'idempotencyKey',
  ];
  for (const field of fields) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `field "${field}" is required and must be a non-empty string`,
          details: { field },
        },
      };
    }
  }
  const reason = (raw['reason'] as string).trim();
  if (reason.length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `field "reason" exceeds max length ${MAX_REASON_LENGTH}`,
        details: { field: 'reason', maxLength: MAX_REASON_LENGTH },
      },
    };
  }
  const idempotencyKey = (raw['idempotencyKey'] as string).trim();
  if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `field "idempotencyKey" exceeds max length ${MAX_IDEMPOTENCY_KEY_LENGTH}`,
        details: { field: 'idempotencyKey', maxLength: MAX_IDEMPOTENCY_KEY_LENGTH },
      },
    };
  }
  return {
    ok: true,
    value: {
      tenantId: (raw['tenantId'] as string).trim(),
      noticeId: (raw['noticeId'] as string).trim(),
      operatorId: (raw['operatorId'] as string).trim(),
      reason,
      idempotencyKey,
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGen: IdGenerator = { next: () => randomUUID() };

export async function reopenClosedNotice(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ReopenClosedNoticeResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const clock = deps.clock ?? defaultClock;
  const idGen = deps.idGen ?? defaultIdGen;

  const replay = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
  if (replay) {
    if (replay.noticeId !== req.noticeId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different notice',
          details: { noticeId: replay.noticeId },
        },
      };
    }
    return {
      ok: true,
      value: {
        noticeId: replay.noticeId,
        status: replay.status,
        reopenedAt: replay.reopenedAt ?? replay.closedAt,
        version: replay.version,
        idempotentReplay: true,
      },
    };
  }

  const record = await deps.repo.findById(req.tenantId, req.noticeId);
  if (!record) {
    return {
      ok: false,
      error: {
        code: 'NOTICE_NOT_FOUND',
        message: `notice ${req.noticeId} not found`,
        details: { noticeId: req.noticeId },
      },
    };
  }
  if (record.status !== 'closed') {
    return {
      ok: false,
      error: {
        code: 'NOTICE_NOT_CLOSED',
        message: `notice ${req.noticeId} is not in closed status`,
        details: { noticeId: req.noticeId, status: record.status },
      },
    };
  }

  const reopenedAt = clock.now().toISOString();
  const updated: ClosedNoticeRecord = {
    ...record,
    status: 'reopened',
    reopenedAt,
    reopenReason: req.reason,
    version: record.version + 1,
  };
  const saved = await deps.repo.saveReopen(updated, req.idempotencyKey, req.operatorId);
  void idGen;
  return {
    ok: true,
    value: {
      noticeId: saved.noticeId,
      status: saved.status,
      reopenedAt: saved.reopenedAt ?? reopenedAt,
      version: saved.version,
      idempotentReplay: false,
    },
  };
}

export function createInMemoryNoticeRepo(seed: ClosedNoticeRecord[] = []): NoticeRepo {
  const byId = new Map<string, ClosedNoticeRecord>();
  const idempotency = new Map<string, string>();
  for (const record of seed) {
    byId.set(`${record.tenantId}::${record.noticeId}`, { ...record });
  }
  const keyOf = (tenantId: string, noticeId: string): string => `${tenantId}::${noticeId}`;
  const idemKey = (tenantId: string, key: string): string => `${tenantId}::${key}`;
  return {
    async findById(tenantId, noticeId) {
      const found = byId.get(keyOf(tenantId, noticeId));
      return found ? { ...found } : null;
    },
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      const noticeId = idempotency.get(idemKey(tenantId, idempotencyKey));
      if (!noticeId) {
        return null;
      }
      const found = byId.get(keyOf(tenantId, noticeId));
      return found ? { ...found } : null;
    },
    async saveReopen(record, idempotencyKey) {
      byId.set(keyOf(record.tenantId, record.noticeId), { ...record });
      idempotency.set(idemKey(record.tenantId, idempotencyKey), record.noticeId);
      return { ...record };
    },
  };
}
