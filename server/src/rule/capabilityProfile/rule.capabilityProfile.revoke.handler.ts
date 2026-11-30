import { randomUUID } from 'node:crypto';

export type CapabilityProfileStatus = 'active' | 'revoked';

export interface CapabilityProfileRecord {
  profileId: string;
  tenantId: string;
  capabilityKey: string;
  status: CapabilityProfileStatus;
  revokedAt: string | null;
  revokeReason: string | null;
  version: number;
}

export interface RevokeCapabilityProfileRequest {
  tenantId: string;
  profileId: string;
  reason: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface RevokeCapabilityProfileResponse {
  profileId: string;
  tenantId: string;
  status: CapabilityProfileStatus;
  revokedAt: string;
  revokeReason: string;
  version: number;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface CapabilityProfileRepo {
  findById(tenantId: string, profileId: string): Promise<CapabilityProfileRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CapabilityProfileRecord | null>;
  saveRevoked(
    record: CapabilityProfileRecord,
    idempotencyKey: string,
  ): Promise<CapabilityProfileRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface RevokeDeps {
  repo: CapabilityProfileRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const TENANT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATOR_ID_RE = /^[A-Za-z0-9_.@-]{1,128}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const REASON_MIN = 1;
const REASON_MAX = 512;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateRevokeRequest(
  raw: unknown,
): HandlerResult<RevokeCapabilityProfileRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return invalid('request body must be an object');
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body.tenantId) || !TENANT_ID_RE.test(body.tenantId)) {
    return invalid('tenantId is required and must match /^[A-Za-z0-9_-]{1,64}$/', {
      field: 'tenantId',
    });
  }
  if (!isNonEmptyString(body.profileId) || !PROFILE_ID_RE.test(body.profileId)) {
    return invalid('profileId is required and must match /^[A-Za-z0-9_-]{1,64}$/', {
      field: 'profileId',
    });
  }
  if (!isNonEmptyString(body.operatorId) || !OPERATOR_ID_RE.test(body.operatorId)) {
    return invalid('operatorId is required and must match /^[A-Za-z0-9_.@-]{1,128}$/', {
      field: 'operatorId',
    });
  }
  if (!isNonEmptyString(body.idempotencyKey) || !IDEMPOTENCY_KEY_RE.test(body.idempotencyKey)) {
    return invalid('idempotencyKey is required and must match /^[A-Za-z0-9_.:-]{8,128}$/', {
      field: 'idempotencyKey',
    });
  }
  if (typeof body.reason !== 'string') {
    return invalid('reason is required and must be a string', { field: 'reason' });
  }
  const reason = body.reason.trim();
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
    return invalid(`reason length must be between ${REASON_MIN} and ${REASON_MAX}`, {
      field: 'reason',
    });
  }

  return {
    ok: true,
    value: {
      tenantId: body.tenantId,
      profileId: body.profileId,
      reason,
      operatorId: body.operatorId,
      idempotencyKey: body.idempotencyKey,
    },
  };
}

export class RevokeCapabilityProfileService {
  private readonly repo: CapabilityProfileRepo;
  private readonly clock: Clock;
  private readonly idGen: IdGenerator;

  constructor(deps: RevokeDeps) {
    this.repo = deps.repo;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.idGen = deps.idGen ?? { next: () => randomUUID() };
  }

  async revoke(
    req: RevokeCapabilityProfileRequest,
  ): Promise<HandlerResult<RevokeCapabilityProfileResponse>> {
    try {
      const replay = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
      if (replay) {
        if (replay.profileId !== req.profileId) {
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'idempotencyKey already used for a different profile',
              details: { profileId: replay.profileId },
            },
          };
        }
        return {
          ok: true,
          value: {
            profileId: replay.profileId,
            tenantId: replay.tenantId,
            status: replay.status,
            revokedAt: replay.revokedAt ?? this.clock.now().toISOString(),
            revokeReason: replay.revokeReason ?? req.reason,
            version: replay.version,
            idempotentReplay: true,
          },
        };
      }

      const existing = await this.repo.findById(req.tenantId, req.profileId);
      if (!existing) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: 'capability profile not found',
            details: { tenantId: req.tenantId, profileId: req.profileId },
          },
        };
      }

      if (existing.status === 'revoked') {
        return {
          ok: true,
          value: {
            profileId: existing.profileId,
            tenantId: existing.tenantId,
            status: existing.status,
            revokedAt: existing.revokedAt ?? this.clock.now().toISOString(),
            revokeReason: existing.revokeReason ?? req.reason,
            version: existing.version,
            idempotentReplay: true,
          },
        };
      }

      const revokedAt = this.clock.now().toISOString();
      const toSave: CapabilityProfileRecord = {
        ...existing,
        status: 'revoked',
        revokedAt,
        revokeReason: req.reason,
        version: existing.version + 1,
      };
      const saved = await this.repo.saveRevoked(toSave, req.idempotencyKey);

      return {
        ok: true,
        value: {
          profileId: saved.profileId,
          tenantId: saved.tenantId,
          status: saved.status,
          revokedAt: saved.revokedAt ?? revokedAt,
          revokeReason: saved.revokeReason ?? req.reason,
          version: saved.version,
          idempotentReplay: false,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'failed to revoke capability profile',
          details: { cause: err instanceof Error ? err.message : String(err) },
        },
      };
    }
  }
}

export function createRevokeCapabilityProfileHandler(deps: RevokeDeps) {
  const service = new RevokeCapabilityProfileService(deps);
  return async function handler(
    raw: unknown,
  ): Promise<HandlerResult<RevokeCapabilityProfileResponse>> {
    const validated = validateRevokeRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    return service.revoke(validated.value);
  };
}

export class InMemoryCapabilityProfileRepo implements CapabilityProfileRepo {
  private readonly profiles = new Map<string, CapabilityProfileRecord>();
  private readonly idempotency = new Map<string, string>();

  private key(tenantId: string, profileId: string): string {
    return `${tenantId}::${profileId}`;
  }

  seed(record: CapabilityProfileRecord): void {
    this.profiles.set(this.key(record.tenantId, record.profileId), { ...record });
  }

  async findById(tenantId: string, profileId: string): Promise<CapabilityProfileRecord | null> {
    const found = this.profiles.get(this.key(tenantId, profileId));
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CapabilityProfileRecord | null> {
    const profileId = this.idempotency.get(`${tenantId}::${idempotencyKey}`);
    if (!profileId) {
      return null;
    }
    return this.findById(tenantId, profileId);
  }

  async saveRevoked(
    record: CapabilityProfileRecord,
    idempotencyKey: string,
  ): Promise<CapabilityProfileRecord> {
    const stored: CapabilityProfileRecord = { ...record };
    this.profiles.set(this.key(record.tenantId, record.profileId), stored);
    this.idempotency.set(`${record.tenantId}::${idempotencyKey}`, record.profileId);
    return { ...stored };
  }
}
