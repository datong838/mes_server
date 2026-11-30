import { randomUUID } from 'node:crypto';

export type BusinessLockStatus = 'held' | 'released';

export interface BusinessLockRecord {
  lockId: string;
  tenantId: string;
  resource: string;
  ownerId: string;
  status: BusinessLockStatus;
  releasedAt: string | null;
  version: number;
}

export interface ReleaseLockRequest {
  tenantId: string;
  lockId: string;
  ownerId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface ReleaseLockResponse {
  lockId: string;
  status: BusinessLockStatus;
  releasedAt: string | null;
  alreadyReleased: boolean;
  version: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'LOCK_NOT_FOUND'
  | 'LOCK_OWNER_MISMATCH'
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

export interface BusinessLockRepo {
  findById(tenantId: string, lockId: string): Promise<BusinessLockRecord | null>;
  markReleased(
    tenantId: string,
    lockId: string,
    expectedVersion: number,
    releasedAt: string,
  ): Promise<BusinessLockRecord | null>;
  findIdempotency(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<{ requestHash: string; response: ReleaseLockResponse } | null>;
  saveIdempotency(
    tenantId: string,
    idempotencyKey: string,
    requestHash: string,
    response: ReleaseLockResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: BusinessLockRepo;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hashRequest(req: ReleaseLockRequest): string {
  return [req.tenantId, req.lockId, req.ownerId, req.reason ?? ''].join('|');
}

export function validateReleaseRequest(input: unknown): HandlerResult<ReleaseLockRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid' } };
  }
  if (!isNonEmptyString(raw.lockId) || !ID_PATTERN.test(raw.lockId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'lockId is invalid' } };
  }
  if (!isNonEmptyString(raw.ownerId) || !ID_PATTERN.test(raw.ownerId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'ownerId is invalid' } };
  }
  if (raw.reason !== undefined && (typeof raw.reason !== 'string' || raw.reason.length > 512)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string <= 512 chars' } };
  }
  if (
    raw.idempotencyKey !== undefined &&
    (typeof raw.idempotencyKey !== 'string' || !ID_PATTERN.test(raw.idempotencyKey))
  ) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' } };
  }
  const req: ReleaseLockRequest = {
    tenantId: raw.tenantId,
    lockId: raw.lockId,
    ownerId: raw.ownerId,
  };
  if (typeof raw.reason === 'string') req.reason = raw.reason;
  if (typeof raw.idempotencyKey === 'string') req.idempotencyKey = raw.idempotencyKey;
  return { ok: true, data: req };
}

export async function releaseBusinessLock(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ReleaseLockResponse>> {
  const validated = validateReleaseRequest(input);
  if (!validated.ok) return validated;
  const req = validated.data;
  const clock = deps.clock ?? { now: () => new Date() };

  try {
    if (req.idempotencyKey) {
      const existing = await deps.repo.findIdempotency(req.tenantId, req.idempotencyKey);
      if (existing) {
        if (existing.requestHash !== hashRequest(req)) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey reused with different payload',
            },
          };
        }
        return { ok: true, data: existing.response };
      }
    }

    const lock = await deps.repo.findById(req.tenantId, req.lockId);
    if (!lock) {
      return { ok: false, error: { code: 'LOCK_NOT_FOUND', message: 'business lock not found' } };
    }
    if (lock.ownerId !== req.ownerId) {
      return {
        ok: false,
        error: { code: 'LOCK_OWNER_MISMATCH', message: 'lock is owned by another owner' },
      };
    }

    let response: ReleaseLockResponse;
    if (lock.status === 'released') {
      response = {
        lockId: lock.lockId,
        status: 'released',
        releasedAt: lock.releasedAt,
        alreadyReleased: true,
        version: lock.version,
      };
    } else {
      const releasedAt = clock.now().toISOString();
      const updated = await deps.repo.markReleased(
        req.tenantId,
        req.lockId,
        lock.version,
        releasedAt,
      );
      if (!updated) {
        return {
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'concurrent release detected, retry' },
        };
      }
      response = {
        lockId: updated.lockId,
        status: 'released',
        releasedAt: updated.releasedAt,
        alreadyReleased: false,
        version: updated.version,
      };
    }

    if (req.idempotencyKey) {
      await deps.repo.saveIdempotency(
        req.tenantId,
        req.idempotencyKey,
        hashRequest(req),
        response,
      );
    }
    return { ok: true, data: response };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'unexpected error',
      },
    };
  }
}

export function createInMemoryRepo(seed: BusinessLockRecord[] = []): BusinessLockRepo {
  const locks = new Map<string, BusinessLockRecord>();
  for (const l of seed) locks.set(`${l.tenantId}:${l.lockId}`, { ...l });
  const idem = new Map<string, { requestHash: string; response: ReleaseLockResponse }>();
  return {
    async findById(tenantId, lockId) {
      const found = locks.get(`${tenantId}:${lockId}`);
      return found ? { ...found } : null;
    },
    async markReleased(tenantId, lockId, expectedVersion, releasedAt) {
      const key = `${tenantId}:${lockId}`;
      const found = locks.get(key);
      if (!found || found.version !== expectedVersion || found.status !== 'held') return null;
      const updated: BusinessLockRecord = {
        ...found,
        status: 'released',
        releasedAt,
        version: found.version + 1,
      };
      locks.set(key, updated);
      return { ...updated };
    },
    async findIdempotency(tenantId, idempotencyKey) {
      const found = idem.get(`${tenantId}:${idempotencyKey}`);
      return found ? { requestHash: found.requestHash, response: { ...found.response } } : null;
    },
    async saveIdempotency(tenantId, idempotencyKey, requestHash, response) {
      idem.set(`${tenantId}:${idempotencyKey}`, { requestHash, response: { ...response } });
    },
  };
}

export function newLockId(): string {
  return randomUUID();
}
