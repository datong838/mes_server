import { createHash } from 'node:crypto';

/**
 * sourceDevice.registerAuthorized
 *
 * Registers an authorization record binding a source device to an owner/tenant
 * with a set of granted scopes. The handler performs strict input validation,
 * enforces idempotency via a deterministic idempotency key, and delegates
 * persistence to a repo abstraction (in-memory default, injectable for tests).
 */

export type RegisterAuthorizedRequest = {
  deviceId: string;
  tenantId: string;
  ownerId: string;
  scopes: string[];
  /** Optional client supplied idempotency token. */
  idempotencyKey?: string;
  /** Optional correlation id for tracing. */
  requestId?: string;
};

export type RegisterAuthorizedResponse = {
  authorizationId: string;
  deviceId: string;
  tenantId: string;
  ownerId: string;
  scopes: string[];
  status: 'active';
  createdAt: string;
  /** True when the record already existed and was returned unchanged. */
  idempotent: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'DUPLICATE_CONFLICT'
  | 'INTERNAL_ERROR';

export type HandlerError = {
  ok: false;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
};

export type HandlerSuccess = {
  ok: true;
  data: RegisterAuthorizedResponse;
};

export type HandlerResult = HandlerSuccess | HandlerError;

export type AuthorizationRecord = {
  authorizationId: string;
  deviceId: string;
  tenantId: string;
  ownerId: string;
  scopes: string[];
  status: 'active';
  createdAt: string;
  idempotencyKey: string;
};

/** Repo abstraction: data access layer. */
export interface AuthorizationRepo {
  findByIdempotencyKey(key: string): Promise<AuthorizationRecord | undefined>;
  insert(record: AuthorizationRecord): Promise<void>;
}

/** In-memory repo used as the default data access implementation. */
export class InMemoryAuthorizationRepo implements AuthorizationRepo {
  private readonly byKey = new Map<string, AuthorizationRecord>();

  async findByIdempotencyKey(key: string): Promise<AuthorizationRecord | undefined> {
    return this.byKey.get(key);
  }

  async insert(record: AuthorizationRecord): Promise<void> {
    if (this.byKey.has(record.idempotencyKey)) {
      throw new Error(`duplicate idempotency key: ${record.idempotencyKey}`);
    }
    this.byKey.set(record.idempotencyKey, record);
  }
}

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{3,128}$/;
const TENANT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const OWNER_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SCOPE_RE = /^[a-z][a-z0-9._:-]{0,63}$/;
const MAX_SCOPES = 64;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerError {
  return details ? { ok: false, code, message, details } : { ok: false, code, message };
}

function validate(input: unknown): { ok: true; value: RegisterAuthorizedRequest } | HandlerError {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be a JSON object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.deviceId)) {
    return fail('MISSING_FIELD', 'deviceId is required', { field: 'deviceId' });
  }
  if (!DEVICE_ID_RE.test(raw.deviceId)) {
    return fail('INVALID_ARGUMENT', 'deviceId has invalid format', { field: 'deviceId' });
  }

  if (!isNonEmptyString(raw.tenantId)) {
    return fail('MISSING_FIELD', 'tenantId is required', { field: 'tenantId' });
  }
  if (!TENANT_ID_RE.test(raw.tenantId)) {
    return fail('INVALID_ARGUMENT', 'tenantId has invalid format', { field: 'tenantId' });
  }

  if (!isNonEmptyString(raw.ownerId)) {
    return fail('MISSING_FIELD', 'ownerId is required', { field: 'ownerId' });
  }
  if (!OWNER_ID_RE.test(raw.ownerId)) {
    return fail('INVALID_ARGUMENT', 'ownerId has invalid format', { field: 'ownerId' });
  }

  if (!Array.isArray(raw.scopes)) {
    return fail('MISSING_FIELD', 'scopes is required and must be an array', { field: 'scopes' });
  }
  if (raw.scopes.length === 0) {
    return fail('INVALID_ARGUMENT', 'scopes must contain at least one scope', { field: 'scopes' });
  }
  if (raw.scopes.length > MAX_SCOPES) {
    return fail('INVALID_ARGUMENT', `scopes must not exceed ${MAX_SCOPES} entries`, { field: 'scopes' });
  }
  const scopes: string[] = [];
  for (const s of raw.scopes) {
    if (typeof s !== 'string' || !SCOPE_RE.test(s)) {
      return fail('INVALID_ARGUMENT', 'each scope must match /^[a-z][a-z0-9._:-]{0,63}$/', {
        field: 'scopes',
        value: s,
      });
    }
    scopes.push(s);
  }
  const uniqueScopes = Array.from(new Set(scopes));

  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string when provided', {
      field: 'idempotencyKey',
    });
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return fail('INVALID_ARGUMENT', 'requestId must be a non-empty string when provided', {
      field: 'requestId',
    });
  }

  const value: RegisterAuthorizedRequest = {
    deviceId: raw.deviceId,
    tenantId: raw.tenantId,
    ownerId: raw.ownerId,
    scopes: uniqueScopes,
  };
  if (isNonEmptyString(raw.idempotencyKey)) value.idempotencyKey = raw.idempotencyKey;
  if (isNonEmptyString(raw.requestId)) value.requestId = raw.requestId;
  return { ok: true, value };
}

function computeIdempotencyKey(req: RegisterAuthorizedRequest): string {
  if (req.idempotencyKey) return `client:${req.idempotencyKey}`;
  const canonical = JSON.stringify({
    deviceId: req.deviceId,
    tenantId: req.tenantId,
    ownerId: req.ownerId,
    scopes: [...req.scopes].sort(),
  });
  return `derived:${createHash('sha256').update(canonical).digest('hex')}`;
}

function computeAuthorizationId(idempotencyKey: string): string {
  return `authz_${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}`;
}

function toResponse(record: AuthorizationRecord, idempotent: boolean): RegisterAuthorizedResponse {
  return {
    authorizationId: record.authorizationId,
    deviceId: record.deviceId,
    tenantId: record.tenantId,
    ownerId: record.ownerId,
    scopes: [...record.scopes],
    status: record.status,
    createdAt: record.createdAt,
    idempotent,
  };
}

/**
 * Handler: validates input, orchestrates idempotency check + insert.
 */
export async function registerAuthorized(
  input: unknown,
  repo: AuthorizationRepo = new InMemoryAuthorizationRepo(),
  now: () => Date = () => new Date(),
): Promise<HandlerResult> {
  const validated = validate(input);
  if (!('ok' in validated) || validated.ok !== true) {
    return validated as HandlerError;
  }
  const req = validated.value;

  try {
    const idempotencyKey = computeIdempotencyKey(req);
    const existing = await repo.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      return { ok: true, data: toResponse(existing, true) };
    }

    const record: AuthorizationRecord = {
      authorizationId: computeAuthorizationId(idempotencyKey),
      deviceId: req.deviceId,
      tenantId: req.tenantId,
      ownerId: req.ownerId,
      scopes: [...req.scopes],
      status: 'active',
      createdAt: now().toISOString(),
      idempotencyKey,
    };

    await repo.insert(record);
    return { ok: true, data: toResponse(record, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    if (message.startsWith('duplicate idempotency key')) {
      return fail('DUPLICATE_CONFLICT', 'authorization already exists for this request', {
        reason: message,
      });
    }
    return fail('INTERNAL_ERROR', 'failed to register authorization', { reason: message });
  }
}

export default registerAuthorized;
