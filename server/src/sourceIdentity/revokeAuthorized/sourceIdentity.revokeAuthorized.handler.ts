import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_REVOKED'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface RevokeAuthorizedRequest {
  sourceIdentityId: string;
  authorizationId: string;
  reason?: string;
  operatorId: string;
  idempotencyKey?: string;
}

export interface RevokeAuthorizedResponse {
  sourceIdentityId: string;
  authorizationId: string;
  status: 'REVOKED';
  revokedAt: string;
  operatorId: string;
  idempotentReplay: boolean;
}

export interface AuthorizationRecord {
  sourceIdentityId: string;
  authorizationId: string;
  status: 'ACTIVE' | 'REVOKED';
  revokedAt: string | null;
  operatorId: string | null;
}

export interface RevokeAuthorizedRepo {
  findAuthorization(
    sourceIdentityId: string,
    authorizationId: string,
  ): Promise<AuthorizationRecord | null>;
  markRevoked(
    sourceIdentityId: string,
    authorizationId: string,
    revokedAt: string,
    operatorId: string,
    reason: string | null,
  ): Promise<AuthorizationRecord>;
  findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<RevokeAuthorizedResponse | null>;
  saveIdempotencyKey(
    idempotencyKey: string,
    response: RevokeAuthorizedResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: RevokeAuthorizedRepo;
  clock?: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_REASON_LENGTH = 512;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(message: string, details?: Record<string, unknown>): Result<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateRequest(input: unknown): Result<RevokeAuthorizedRequest> {
  if (typeof input !== 'object' || input === null) {
    return invalid('request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.sourceIdentityId) || !ID_PATTERN.test(raw.sourceIdentityId)) {
    return invalid('sourceIdentityId is required and must match [A-Za-z0-9_-]{1,128}');
  }
  if (!isNonEmptyString(raw.authorizationId) || !ID_PATTERN.test(raw.authorizationId)) {
    return invalid('authorizationId is required and must match [A-Za-z0-9_-]{1,128}');
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return invalid('operatorId is required and must match [A-Za-z0-9_-]{1,128}');
  }

  let reason: string | undefined;
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') {
      return invalid('reason must be a string when provided');
    }
    if (raw.reason.length > MAX_REASON_LENGTH) {
      return invalid(`reason must be at most ${MAX_REASON_LENGTH} characters`);
    }
    reason = raw.reason;
  }

  let idempotencyKey: string | undefined;
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null) {
    if (
      typeof raw.idempotencyKey !== 'string' ||
      !IDEMPOTENCY_PATTERN.test(raw.idempotencyKey)
    ) {
      return invalid('idempotencyKey must match [A-Za-z0-9_.:-]{1,200}');
    }
    idempotencyKey = raw.idempotencyKey;
  }

  return {
    ok: true,
    value: {
      sourceIdentityId: raw.sourceIdentityId,
      authorizationId: raw.authorizationId,
      operatorId: raw.operatorId,
      ...(reason !== undefined ? { reason } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    },
  };
}

export async function revokeAuthorizedService(
  req: RevokeAuthorizedRequest,
  deps: HandlerDeps,
): Promise<Result<RevokeAuthorizedResponse>> {
  const clock: Clock = deps.clock ?? { now: () => new Date() };

  if (req.idempotencyKey) {
    const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (
        existing.sourceIdentityId !== req.sourceIdentityId ||
        existing.authorizationId !== req.authorizationId
      ) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different authorization',
          },
        };
      }
      return { ok: true, value: { ...existing, idempotentReplay: true } };
    }
  }

  const record = await deps.repo.findAuthorization(
    req.sourceIdentityId,
    req.authorizationId,
  );
  if (!record) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'authorization not found for sourceIdentity',
        details: {
          sourceIdentityId: req.sourceIdentityId,
          authorizationId: req.authorizationId,
        },
      },
    };
  }

  if (record.status === 'REVOKED') {
    const replay: RevokeAuthorizedResponse = {
      sourceIdentityId: record.sourceIdentityId,
      authorizationId: record.authorizationId,
      status: 'REVOKED',
      revokedAt: record.revokedAt ?? clock.now().toISOString(),
      operatorId: record.operatorId ?? req.operatorId,
      idempotentReplay: true,
    };
    if (req.idempotencyKey) {
      await deps.repo.saveIdempotencyKey(req.idempotencyKey, replay);
    }
    return { ok: true, value: replay };
  }

  const revokedAt = clock.now().toISOString();
  const updated = await deps.repo.markRevoked(
    req.sourceIdentityId,
    req.authorizationId,
    revokedAt,
    req.operatorId,
    req.reason ?? null,
  );

  const response: RevokeAuthorizedResponse = {
    sourceIdentityId: updated.sourceIdentityId,
    authorizationId: updated.authorizationId,
    status: 'REVOKED',
    revokedAt: updated.revokedAt ?? revokedAt,
    operatorId: updated.operatorId ?? req.operatorId,
    idempotentReplay: false,
  };

  if (req.idempotencyKey) {
    await deps.repo.saveIdempotencyKey(req.idempotencyKey, response);
  }

  return { ok: true, value: response };
}

export interface HandlerContext {
  requestId?: string;
}

export interface HandlerOutput {
  status: number;
  body: Record<string, unknown>;
}

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  NOT_FOUND: 404,
  ALREADY_REVOKED: 409,
  CONFLICT: 409,
  INTERNAL: 500,
};

export async function revokeAuthorizedHandler(
  input: unknown,
  deps: HandlerDeps,
  ctx: HandlerContext = {},
): Promise<HandlerOutput> {
  const requestId = ctx.requestId ?? randomUUID();
  const validated = validateRequest(input);
  if (!validated.ok) {
    return {
      status: STATUS_BY_CODE[validated.error.code],
      body: {
        ok: false,
        requestId,
        error: validated.error,
      },
    };
  }

  try {
    const result = await revokeAuthorizedService(validated.value, deps);
    if (!result.ok) {
      return {
        status: STATUS_BY_CODE[result.error.code],
        body: { ok: false, requestId, error: result.error },
      };
    }
    return {
      status: 200,
      body: { ok: true, requestId, data: result.value },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      status: STATUS_BY_CODE.INTERNAL,
      body: {
        ok: false,
        requestId,
        error: { code: 'INTERNAL', message },
      },
    };
  }
}
