import { randomUUID } from 'node:crypto';

export type RuleErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_REVOKED'
  | 'INTERNAL';

export interface RuleError {
  code: RuleErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface RevokePublisherKeyRequest {
  publisherKeyId: string;
  reason?: string;
  operatorId?: string;
  requestId?: string;
}

export interface RevokePublisherKeyResponse {
  publisherKeyId: string;
  status: 'REVOKED';
  revokedAt: string;
  reason: string | null;
  operatorId: string | null;
  idempotent: boolean;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RuleError };

export interface PublisherKeyRecord {
  publisherKeyId: string;
  tenantId: string;
  status: 'ACTIVE' | 'REVOKED';
  revokedAt: string | null;
  revokeReason: string | null;
  revokedBy: string | null;
}

export interface PublisherKeyRepo {
  findById(publisherKeyId: string): Promise<PublisherKeyRecord | null>;
  markRevoked(input: {
    publisherKeyId: string;
    revokedAt: string;
    reason: string | null;
    operatorId: string | null;
  }): Promise<PublisherKeyRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: PublisherKeyRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const MAX_REASON_LENGTH = 512;
const MAX_ID_LENGTH = 128;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(raw: unknown): HandlerResult<RevokePublisherKeyRequest> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const input = raw as Record<string, unknown>;

  if (!isNonEmptyString(input.publisherKeyId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'publisherKeyId is required and must be a non-empty string',
        details: { field: 'publisherKeyId' },
      },
    };
  }
  const publisherKeyId = input.publisherKeyId.trim();
  if (publisherKeyId.length > MAX_ID_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `publisherKeyId must be at most ${MAX_ID_LENGTH} characters`,
        details: { field: 'publisherKeyId' },
      },
    };
  }

  let reason: string | undefined;
  if (input.reason !== undefined && input.reason !== null) {
    if (typeof input.reason !== 'string') {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'reason must be a string when provided',
          details: { field: 'reason' },
        },
      };
    }
    const trimmed = input.reason.trim();
    if (trimmed.length > MAX_REASON_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `reason must be at most ${MAX_REASON_LENGTH} characters`,
          details: { field: 'reason' },
        },
      };
    }
    reason = trimmed.length > 0 ? trimmed : undefined;
  }

  let operatorId: string | undefined;
  if (input.operatorId !== undefined && input.operatorId !== null) {
    if (!isNonEmptyString(input.operatorId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'operatorId must be a non-empty string when provided',
          details: { field: 'operatorId' },
        },
      };
    }
    operatorId = input.operatorId.trim();
  }

  let requestId: string | undefined;
  if (input.requestId !== undefined && input.requestId !== null) {
    if (!isNonEmptyString(input.requestId)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'requestId must be a non-empty string when provided',
          details: { field: 'requestId' },
        },
      };
    }
    requestId = input.requestId.trim();
  }

  return { ok: true, value: { publisherKeyId, reason, operatorId, requestId } };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGen: IdGenerator = { next: () => randomUUID() };

export async function revokePublisherKey(
  raw: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RevokePublisherKeyResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const clock = deps.clock ?? defaultClock;
  const idGen = deps.idGen ?? defaultIdGen;

  try {
    const existing = await deps.repo.findById(req.publisherKeyId);
    if (existing === null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `publisher key ${req.publisherKeyId} not found`,
          details: { publisherKeyId: req.publisherKeyId },
        },
      };
    }

    if (existing.status === 'REVOKED') {
      return {
        ok: true,
        value: {
          publisherKeyId: existing.publisherKeyId,
          status: 'REVOKED',
          revokedAt: existing.revokedAt ?? clock.now().toISOString(),
          reason: existing.revokeReason,
          operatorId: existing.revokedBy,
          idempotent: true,
        },
      };
    }

    const revokedAt = clock.now().toISOString();
    const reason = req.reason ?? null;
    const operatorId = req.operatorId ?? null;
    const updated = await deps.repo.markRevoked({
      publisherKeyId: req.publisherKeyId,
      revokedAt,
      reason,
      operatorId,
    });

    return {
      ok: true,
      value: {
        publisherKeyId: updated.publisherKeyId,
        status: 'REVOKED',
        revokedAt: updated.revokedAt ?? revokedAt,
        reason: updated.revokeReason,
        operatorId: updated.revokedBy,
        idempotent: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: 'failed to revoke publisher key',
        details: { cause: message, traceId: idGen.next() },
      },
    };
  }
}

export const handler = revokePublisherKey;
export default revokePublisherKey;
