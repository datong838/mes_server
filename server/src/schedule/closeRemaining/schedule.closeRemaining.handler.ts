import { randomUUID } from 'node:crypto';

export type ScheduleStatus = 'open' | 'closed' | 'cancelled';

export interface ScheduleRecord {
  scheduleId: string;
  tenantId: string;
  status: ScheduleStatus;
  remainingSlots: number;
  version: number;
  updatedAt: string;
}

export interface CloseRemainingRequest {
  tenantId: string;
  scheduleId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
}

export interface CloseRemainingResponse {
  scheduleId: string;
  status: ScheduleStatus;
  closedSlots: number;
  remainingSlots: number;
  version: number;
  idempotentReplay: boolean;
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SCHEDULE_NOT_FOUND'
  | 'SCHEDULE_NOT_OPEN'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ScheduleRepo {
  findById(tenantId: string, scheduleId: string): Promise<ScheduleRecord | null>;
  closeRemaining(
    tenantId: string,
    scheduleId: string,
    expectedVersion: number,
    now: string,
  ): Promise<ScheduleRecord | null>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<CloseRemainingResponse | null>;
  put(tenantId: string, key: string, value: CloseRemainingResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  scheduleRepo: ScheduleRepo;
  idempotencyRepo: IdempotencyRepo;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(input: unknown): HandlerResult<CloseRemainingRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const errors: string[] = [];

  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    errors.push('tenantId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (!isNonEmptyString(raw.scheduleId) || !ID_PATTERN.test(raw.scheduleId)) {
    errors.push('scheduleId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    errors.push('operatorId must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !KEY_PATTERN.test(raw.idempotencyKey)) {
    errors.push('idempotencyKey must match /^[A-Za-z0-9_.:-]{1,128}$/');
  }
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || raw.reason.length > 512) {
      errors.push('reason must be a string of at most 512 characters');
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'invalid request', details: { errors } },
    };
  }

  return {
    ok: true,
    data: {
      tenantId: raw.tenantId as string,
      scheduleId: raw.scheduleId as string,
      operatorId: raw.operatorId as string,
      idempotencyKey: raw.idempotencyKey as string,
      ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };

export async function closeRemaining(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<CloseRemainingResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const clock = deps.clock ?? defaultClock;

  try {
    const cached = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
    if (cached) {
      if (cached.scheduleId !== req.scheduleId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotency key already used for a different schedule',
            details: { scheduleId: cached.scheduleId },
          },
        };
      }
      return { ok: true, data: { ...cached, idempotentReplay: true } };
    }

    const current = await deps.scheduleRepo.findById(req.tenantId, req.scheduleId);
    if (!current) {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_NOT_FOUND',
          message: 'schedule not found',
          details: { scheduleId: req.scheduleId },
        },
      };
    }
    if (current.status !== 'open') {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_NOT_OPEN',
          message: 'schedule is not open',
          details: { status: current.status },
        },
      };
    }

    const now = clock.now().toISOString();
    const updated = await deps.scheduleRepo.closeRemaining(
      req.tenantId,
      req.scheduleId,
      current.version,
      now,
    );
    if (!updated) {
      return {
        ok: false,
        error: {
          code: 'SCHEDULE_NOT_OPEN',
          message: 'schedule state changed concurrently, retry',
          details: { scheduleId: req.scheduleId },
        },
      };
    }

    const response: CloseRemainingResponse = {
      scheduleId: updated.scheduleId,
      status: updated.status,
      closedSlots: current.remainingSlots,
      remainingSlots: updated.remainingSlots,
      version: updated.version,
      idempotentReplay: false,
      updatedAt: updated.updatedAt,
    };

    await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);
    return { ok: true, data: response };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'unexpected failure while closing remaining slots',
        details: { traceId: randomUUID(), cause: err instanceof Error ? err.message : String(err) },
      },
    };
  }
}

export interface InMemoryStore {
  schedules: Map<string, ScheduleRecord>;
  idempotency: Map<string, CloseRemainingResponse>;
}

export function createInMemoryDeps(store?: InMemoryStore, clock?: Clock): HandlerDeps & {
  store: InMemoryStore;
} {
  const state: InMemoryStore = store ?? { schedules: new Map(), idempotency: new Map() };
  const scheduleKey = (tenantId: string, scheduleId: string): string => `${tenantId}::${scheduleId}`;
  const idemKey = (tenantId: string, key: string): string => `${tenantId}::${key}`;

  const scheduleRepo: ScheduleRepo = {
    async findById(tenantId, scheduleId) {
      return state.schedules.get(scheduleKey(tenantId, scheduleId)) ?? null;
    },
    async closeRemaining(tenantId, scheduleId, expectedVersion, now) {
      const key = scheduleKey(tenantId, scheduleId);
      const record = state.schedules.get(key);
      if (!record || record.version !== expectedVersion || record.status !== 'open') {
        return null;
      }
      const next: ScheduleRecord = {
        ...record,
        status: 'closed',
        remainingSlots: 0,
        version: record.version + 1,
        updatedAt: now,
      };
      state.schedules.set(key, next);
      return next;
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, key) {
      return state.idempotency.get(idemKey(tenantId, key)) ?? null;
    },
    async put(tenantId, key, value) {
      state.idempotency.set(idemKey(tenantId, key), value);
    },
  };

  return { scheduleRepo, idempotencyRepo, store: state, ...(clock ? { clock } : {}) };
}
