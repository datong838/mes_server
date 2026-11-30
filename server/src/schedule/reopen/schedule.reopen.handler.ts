import { randomUUID } from 'node:crypto';

export type ScheduleStatus = 'draft' | 'published' | 'closed' | 'reopened';

export interface ScheduleRecord {
  id: string;
  tenantId: string;
  title: string;
  status: ScheduleStatus;
  version: number;
  reopenedAt: string | null;
  updatedAt: string;
}

export interface ReopenScheduleRequest {
  tenantId: string;
  scheduleId: string;
  reason: string;
  idempotencyKey: string;
}

export interface ReopenScheduleResponse {
  scheduleId: string;
  status: ScheduleStatus;
  version: number;
  reopenedAt: string;
  idempotentReplay: boolean;
}

export type ScheduleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INTERNAL';

export interface ScheduleError {
  code: ScheduleErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ScheduleError };

export function isScheduleError<T>(v: T | ScheduleError): v is ScheduleError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

export interface ScheduleRepo {
  findById(tenantId: string, scheduleId: string): Promise<ScheduleRecord | null>;
  findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ReopenScheduleResponse | null>;
  saveReopen(
    record: ScheduleRecord,
    idempotencyKey: string,
    response: ReopenScheduleResponse,
  ): Promise<void>;
}

export interface ReopenDeps {
  repo: ScheduleRepo;
  newId?: () => string;
  now?: () => Date;
}

const REOPENABLE: ReadonlySet<ScheduleStatus> = new Set<ScheduleStatus>(['published', 'closed']);

function invalid(message: string, details?: Record<string, unknown>): ScheduleError {
  return { code: 'INVALID_ARGUMENT', message, details };
}

function validateRequest(input: unknown): HandlerResult<ReopenScheduleRequest> {
  if (input == null || typeof input !== 'object') {
    return { ok: false, error: invalid('request body must be an object') };
  }
  const raw = input as Partial<ReopenScheduleRequest>;
  if (typeof raw.tenantId !== 'string' || raw.tenantId.trim() === '') {
    return { ok: false, error: invalid('tenantId is required') };
  }
  if (typeof raw.scheduleId !== 'string' || raw.scheduleId.trim() === '') {
    return { ok: false, error: invalid('scheduleId is required') };
  }
  if (typeof raw.reason !== 'string' || raw.reason.trim() === '') {
    return { ok: false, error: invalid('reason is required') };
  }
  if (raw.reason.length > 500) {
    return { ok: false, error: invalid('reason exceeds 500 characters') };
  }
  if (typeof raw.idempotencyKey !== 'string' || raw.idempotencyKey.trim() === '') {
    return { ok: false, error: invalid('idempotencyKey is required') };
  }
  return {
    ok: true,
    value: {
      tenantId: raw.tenantId.trim(),
      scheduleId: raw.scheduleId.trim(),
      reason: raw.reason.trim(),
      idempotencyKey: raw.idempotencyKey.trim(),
    },
  };
}

export async function reopenSchedule(
  deps: ReopenDeps,
  input: unknown,
): Promise<HandlerResult<ReopenScheduleResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  try {
    const replay = await deps.repo.findIdempotentResult(req.tenantId, req.idempotencyKey);
    if (replay !== null) {
      if (replay.scheduleId !== req.scheduleId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_MISMATCH',
            message: 'idempotencyKey already used for a different schedule',
            details: { scheduleId: replay.scheduleId },
          },
        };
      }
      return { ok: true, value: { ...replay, idempotentReplay: true } };
    }

    const record = await deps.repo.findById(req.tenantId, req.scheduleId);
    if (record === null) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'schedule not found', details: { scheduleId: req.scheduleId } },
      };
    }
    if (!REOPENABLE.has(record.status)) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT_STATE',
          message: `schedule in status ${record.status} cannot be reopened`,
          details: { status: record.status },
        },
      };
    }

    const reopenedAt = now().toISOString();
    const updated: ScheduleRecord = {
      ...record,
      status: 'reopened',
      version: record.version + 1,
      reopenedAt,
      updatedAt: reopenedAt,
    };
    const response: ReopenScheduleResponse = {
      scheduleId: updated.id,
      status: updated.status,
      version: updated.version,
      reopenedAt,
      idempotentReplay: false,
    };
    await deps.repo.saveReopen(updated, req.idempotencyKey, response);
    void newId;
    return { ok: true, value: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export function createInMemoryScheduleRepo(seed: ScheduleRecord[] = []): ScheduleRepo {
  const records = new Map<string, ScheduleRecord>();
  for (const r of seed) {
    records.set(`${r.tenantId}:${r.id}`, { ...r });
  }
  const idempotent = new Map<string, ReopenScheduleResponse>();
  return {
    async findById(tenantId, scheduleId) {
      const found = records.get(`${tenantId}:${scheduleId}`);
      return found ? { ...found } : null;
    },
    async findIdempotentResult(tenantId, idempotencyKey) {
      const found = idempotent.get(`${tenantId}:${idempotencyKey}`);
      return found ? { ...found } : null;
    },
    async saveReopen(record, idempotencyKey, response) {
      records.set(`${record.tenantId}:${record.id}`, { ...record });
      idempotent.set(`${record.tenantId}:${idempotencyKey}`, { ...response });
    },
  };
}
