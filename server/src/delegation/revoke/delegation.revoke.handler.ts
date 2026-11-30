import { randomUUID } from 'node:crypto';

export type DelegationStatus = 'active' | 'revoked';

export interface DelegationRecord {
  delegationId: string;
  tenantId: string;
  delegatorId: string;
  delegateeId: string;
  status: DelegationStatus;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
  version: number;
}

export interface RevokeDelegationRequest {
  tenantId: string;
  delegationId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
}

export interface RevokeDelegationResponse {
  delegationId: string;
  status: DelegationStatus;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DELEGATION_NOT_FOUND'
  | 'FORBIDDEN'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DelegationRepo {
  findById(tenantId: string, delegationId: string): Promise<DelegationRecord | null>;
  markRevoked(
    tenantId: string,
    delegationId: string,
    patch: { revokedAt: string; revokedBy: string; revokeReason: string | null; expectedVersion: number },
  ): Promise<DelegationRecord | null>;
}

export interface IdempotencyStore {
  get(tenantId: string, key: string): Promise<{ requestHash: string; response: RevokeDelegationResponse } | null>;
  put(
    tenantId: string,
    key: string,
    entry: { requestHash: string; response: RevokeDelegationResponse },
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: DelegationRepo;
  idempotency: IdempotencyStore;
  clock: Clock;
}

const MAX_REASON_LENGTH = 512;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validate(raw: unknown): HandlerResult<RevokeDelegationRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const body = raw as Record<string, unknown>;
  const fields: Array<keyof RevokeDelegationRequest> = [
    'tenantId',
    'delegationId',
    'operatorId',
    'idempotencyKey',
  ];
  for (const field of fields) {
    if (!isNonEmptyString(body[field])) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `field '${field}' is required`, details: { field } },
      };
    }
  }
  const tenantId = body['tenantId'] as string;
  const delegationId = body['delegationId'] as string;
  const operatorId = body['operatorId'] as string;
  const idempotencyKey = body['idempotencyKey'] as string;

  if (!ID_PATTERN.test(tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId format invalid', details: { field: 'tenantId' } },
    };
  }
  if (!ID_PATTERN.test(delegationId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'delegationId format invalid',
        details: { field: 'delegationId' },
      },
    };
  }
  if (!ID_PATTERN.test(operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId format invalid', details: { field: 'operatorId' } },
    };
  }
  if (idempotencyKey.length > 128) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey too long',
        details: { field: 'idempotencyKey' },
      },
    };
  }

  let reason: string | undefined;
  if (body['reason'] !== undefined && body['reason'] !== null) {
    if (typeof body['reason'] !== 'string') {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string', details: { field: 'reason' } },
      };
    }
    if (body['reason'].length > MAX_REASON_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `reason exceeds ${MAX_REASON_LENGTH} characters`,
          details: { field: 'reason' },
        },
      };
    }
    reason = body['reason'];
  }

  return { ok: true, value: { tenantId, delegationId, operatorId, reason, idempotencyKey } };
}

function requestHash(req: RevokeDelegationRequest): string {
  return JSON.stringify([req.tenantId, req.delegationId, req.operatorId, req.reason ?? null]);
}

function toResponse(record: DelegationRecord, idempotentReplay: boolean): RevokeDelegationResponse {
  return {
    delegationId: record.delegationId,
    status: record.status,
    revokedAt: record.revokedAt,
    revokedBy: record.revokedBy,
    revokeReason: record.revokeReason,
    version: record.version,
    idempotentReplay,
  };
}

export async function revokeDelegation(
  raw: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RevokeDelegationResponse>> {
  const validated = validate(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const hash = requestHash(req);

  const existing = await deps.idempotency.get(req.tenantId, req.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== hash) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotency key reused with different payload',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return { ok: true, value: { ...existing.response, idempotentReplay: true } };
  }

  const record = await deps.repo.findById(req.tenantId, req.delegationId);
  if (!record) {
    return {
      ok: false,
      error: {
        code: 'DELEGATION_NOT_FOUND',
        message: 'delegation not found',
        details: { delegationId: req.delegationId },
      },
    };
  }

  if (record.delegatorId !== req.operatorId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: 'only the delegator may revoke this delegation',
        details: { delegationId: req.delegationId },
      },
    };
  }

  if (record.status === 'revoked') {
    const replay = toResponse(record, true);
    await deps.idempotency.put(req.tenantId, req.idempotencyKey, { requestHash: hash, response: replay });
    return { ok: true, value: replay };
  }

  const revokedAt = deps.clock.now().toISOString();
  const updated = await deps.repo.markRevoked(req.tenantId, req.delegationId, {
    revokedAt,
    revokedBy: req.operatorId,
    revokeReason: req.reason ?? null,
    expectedVersion: record.version,
  });

  if (!updated) {
    const latest = await deps.repo.findById(req.tenantId, req.delegationId);
    if (!latest) {
      return {
        ok: false,
        error: {
          code: 'DELEGATION_NOT_FOUND',
          message: 'delegation not found',
          details: { delegationId: req.delegationId },
        },
      };
    }
    const replay = toResponse(latest, true);
    await deps.idempotency.put(req.tenantId, req.idempotencyKey, { requestHash: hash, response: replay });
    return { ok: true, value: replay };
  }

  const response = toResponse(updated, false);
  await deps.idempotency.put(req.tenantId, req.idempotencyKey, { requestHash: hash, response });
  return { ok: true, value: response };
}

export function createInMemoryDeps(seed: DelegationRecord[] = []): HandlerDeps {
  const records = new Map<string, DelegationRecord>();
  for (const record of seed) {
    records.set(`${record.tenantId}:${record.delegationId}`, { ...record });
  }
  const idem = new Map<string, { requestHash: string; response: RevokeDelegationResponse }>();
  return {
    repo: {
      async findById(tenantId, delegationId) {
        const found = records.get(`${tenantId}:${delegationId}`);
        return found ? { ...found } : null;
      },
      async markRevoked(tenantId, delegationId, patch) {
        const key = `${tenantId}:${delegationId}`;
        const found = records.get(key);
        if (!found || found.version !== patch.expectedVersion) {
          return null;
        }
        const next: DelegationRecord = {
          ...found,
          status: 'revoked',
          revokedAt: patch.revokedAt,
          revokedBy: patch.revokedBy,
          revokeReason: patch.revokeReason,
          version: found.version + 1,
        };
        records.set(key, next);
        return { ...next };
      },
    },
    idempotency: {
      async get(tenantId, key) {
        return idem.get(`${tenantId}:${key}`) ?? null;
      },
      async put(tenantId, key, entry) {
        idem.set(`${tenantId}:${key}`, entry);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
  };
}

export function newDelegationId(): string {
  return randomUUID();
}
