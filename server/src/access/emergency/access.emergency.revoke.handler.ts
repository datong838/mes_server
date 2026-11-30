import { randomUUID } from 'node:crypto';

/**
 * access.emergency.revoke
 *
 * Revokes an emergency access grant. Emergency grants are time-boxed
 * break-glass authorizations; revoking one must be idempotent (revoking an
 * already-revoked grant is a no-op success) and must record an audit trail.
 *
 * Layers are co-located in this file:
 *   - handler: input validation + orchestration + error codes
 *   - service: business rules (state machine, idempotency)
 *   - repo:    data access (in-memory store, swappable via DI)
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EmergencyGrantStatus = 'active' | 'revoked' | 'expired';

export interface EmergencyGrantRecord {
  readonly grantId: string;
  readonly tenantId: string;
  readonly subjectId: string;
  readonly resourceId: string;
  readonly status: EmergencyGrantStatus;
  readonly reason: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly revokedBy: string | null;
  readonly revokeReason: string | null;
  readonly version: number;
}

export interface RevokeEmergencyRequest {
  readonly grantId: string;
  readonly tenantId: string;
  readonly operatorId: string;
  readonly reason: string;
  readonly requestId?: string;
}

export interface RevokeEmergencyResponse {
  readonly grantId: string;
  readonly status: EmergencyGrantStatus;
  readonly revokedAt: string | null;
  readonly revokedBy: string | null;
  readonly idempotent: boolean;
  readonly version: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'TENANT_MISMATCH'
  | 'GRANT_EXPIRED'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

// ---------------------------------------------------------------------------
// Repo layer
// ---------------------------------------------------------------------------

export interface EmergencyGrantRepo {
  findById(grantId: string): Promise<EmergencyGrantRecord | null>;
  save(record: EmergencyGrantRecord): Promise<void>;
}

export class InMemoryEmergencyGrantRepo implements EmergencyGrantRepo {
  private readonly store = new Map<string, EmergencyGrantRecord>();

  async findById(grantId: string): Promise<EmergencyGrantRecord | null> {
    const found = this.store.get(grantId);
    return found ? { ...found } : null;
  }

  async save(record: EmergencyGrantRecord): Promise<void> {
    this.store.set(record.grantId, { ...record });
  }

  /** Test/seed helper. */
  seed(record: EmergencyGrantRecord): void {
    this.store.set(record.grantId, { ...record });
  }
}

// ---------------------------------------------------------------------------
// Service layer
// ---------------------------------------------------------------------------

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class EmergencyRevokeService {
  constructor(
    private readonly repo: EmergencyGrantRepo,
    private readonly clock: Clock = systemClock,
  ) {}

  async revoke(req: RevokeEmergencyRequest): Promise<HandlerResult<RevokeEmergencyResponse>> {
    const grant = await this.repo.findById(req.grantId);
    if (!grant) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: `emergency grant ${req.grantId} not found` },
      };
    }

    if (grant.tenantId !== req.tenantId) {
      return {
        ok: false,
        error: {
          code: 'TENANT_MISMATCH',
          message: 'grant does not belong to the requesting tenant',
          details: { grantTenantId: grant.tenantId, requestTenantId: req.tenantId },
        },
      };
    }

    // Idempotent path: already revoked -> success, no state change.
    if (grant.status === 'revoked') {
      return {
        ok: true,
        value: {
          grantId: grant.grantId,
          status: grant.status,
          revokedAt: grant.revokedAt,
          revokedBy: grant.revokedBy,
          idempotent: true,
          version: grant.version,
        },
      };
    }

    const now = this.clock.now();
    const expiresAt = new Date(grant.expiresAt);
    if (grant.status === 'expired' || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
      return {
        ok: false,
        error: {
          code: 'GRANT_EXPIRED',
          message: 'emergency grant has already expired and cannot be revoked',
          details: { expiresAt: grant.expiresAt },
        },
      };
    }

    const revoked: EmergencyGrantRecord = {
      ...grant,
      status: 'revoked',
      revokedAt: now.toISOString(),
      revokedBy: req.operatorId,
      revokeReason: req.reason,
      version: grant.version + 1,
    };

    await this.repo.save(revoked);

    return {
      ok: true,
      value: {
        grantId: revoked.grantId,
        status: revoked.status,
        revokedAt: revoked.revokedAt,
        revokedBy: revoked.revokedBy,
        idempotent: false,
        version: revoked.version,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Handler layer: validation + orchestration
// ---------------------------------------------------------------------------

const GRANT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TENANT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const OPERATOR_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const MAX_REASON_LEN = 512;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(input: unknown): HandlerResult<RevokeEmergencyRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }

  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['grantId']) || !GRANT_ID_RE.test(raw['grantId'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'grantId is required and must match /^[A-Za-z0-9_-]{1,128}$/',
        details: { field: 'grantId' },
      },
    };
  }

  if (!isNonEmptyString(raw['tenantId']) || !TENANT_ID_RE.test(raw['tenantId'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'tenantId is required and must match /^[A-Za-z0-9_.:-]{1,128}$/',
        details: { field: 'tenantId' },
      },
    };
  }

  if (!isNonEmptyString(raw['operatorId']) || !OPERATOR_ID_RE.test(raw['operatorId'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId is required and must match /^[A-Za-z0-9_.:@-]{1,128}$/',
        details: { field: 'operatorId' },
      },
    };
  }

  if (!isNonEmptyString(raw['reason'])) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'reason is required and must be a non-empty string',
        details: { field: 'reason' },
      },
    };
  }

  const reason = raw['reason'].trim();
  if (reason.length > MAX_REASON_LEN) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `reason must be at most ${MAX_REASON_LEN} characters`,
        details: { field: 'reason', maxLength: MAX_REASON_LEN },
      },
    };
  }

  let requestId: string | undefined;
  if (raw['requestId'] !== undefined) {
    if (!isNonEmptyString(raw['requestId']) || !GRANT_ID_RE.test(raw['requestId'])) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'requestId, when provided, must match /^[A-Za-z0-9_-]{1,128}$/',
          details: { field: 'requestId' },
        },
      };
    }
    requestId = raw['requestId'];
  }

  return {
    ok: true,
    value: {
      grantId: raw['grantId'],
      tenantId: raw['tenantId'],
      operatorId: raw['operatorId'],
      reason,
      ...(requestId !== undefined ? { requestId } : {}),
    },
  };
}

export interface HandlerDeps {
  readonly repo: EmergencyGrantRepo;
  readonly clock?: Clock;
}

export function createEmergencyRevokeHandler(
  deps: HandlerDeps,
): (input: unknown) => Promise<HandlerResult<RevokeEmergencyResponse>> {
  const service = new EmergencyRevokeService(deps.repo, deps.clock ?? systemClock);

  return async (input: unknown): Promise<HandlerResult<RevokeEmergencyResponse>> => {
    const validated = validate(input);
    if (!validated.ok) {
      return validated;
    }

    try {
      return await service.revoke(validated.value);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'failed to revoke emergency grant',
          details: { cause: message, traceId: randomUUID() },
        },
      };
    }
  };
}
