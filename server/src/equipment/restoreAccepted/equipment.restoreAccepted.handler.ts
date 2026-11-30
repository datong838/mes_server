import { randomUUID } from 'node:crypto';

export type RestoreAcceptedStatus = 'accepted' | 'restored';

export interface RestoreAcceptedRequest {
  equipmentId: string;
  acceptanceId: string;
  operatorId: string;
  reason?: string;
  idempotencyKey: string;
}

export interface RestoreAcceptedResponse {
  equipmentId: string;
  acceptanceId: string;
  status: RestoreAcceptedStatus;
  restoredAt: string;
  idempotencyKey: string;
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

export interface AcceptanceRecord {
  equipmentId: string;
  acceptanceId: string;
  status: RestoreAcceptedStatus;
  restoredAt: string | null;
}

export interface EquipmentRepo {
  findAcceptance(
    equipmentId: string,
    acceptanceId: string,
  ): Promise<AcceptanceRecord | null>;
  markRestored(
    equipmentId: string,
    acceptanceId: string,
    restoredAt: string,
  ): Promise<AcceptanceRecord>;
}

export interface IdempotencyStore {
  get(key: string): Promise<RestoreAcceptedResponse | null>;
  set(key: string, value: RestoreAcceptedResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: EquipmentRepo;
  idempotency: IdempotencyStore;
  clock: Clock;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<RestoreAcceptedRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.equipmentId) || !ID_PATTERN.test(raw.equipmentId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'equipmentId is required and must match [A-Za-z0-9_-]{1,64}',
        details: { field: 'equipmentId' },
      },
    };
  }
  if (!isNonEmptyString(raw.acceptanceId) || !ID_PATTERN.test(raw.acceptanceId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'acceptanceId is required and must match [A-Za-z0-9_-]{1,64}',
        details: { field: 'acceptanceId' },
      },
    };
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'operatorId is required and must match [A-Za-z0-9_-]{1,64}',
        details: { field: 'operatorId' },
      },
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_PATTERN.test(raw.idempotencyKey)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey is required and must match [A-Za-z0-9_.:-]{8,128}',
        details: { field: 'idempotencyKey' },
      },
    };
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'reason must be a string when provided',
        details: { field: 'reason' },
      },
    };
  }
  if (typeof raw.reason === 'string' && raw.reason.length > 512) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'reason must be at most 512 characters',
        details: { field: 'reason' },
      },
    };
  }

  return {
    ok: true,
    value: {
      equipmentId: raw.equipmentId,
      acceptanceId: raw.acceptanceId,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
      ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    },
  };
}

export async function restoreAccepted(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RestoreAcceptedResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;

  try {
    const cached = await deps.idempotency.get(req.idempotencyKey);
    if (cached) {
      if (
        cached.equipmentId !== req.equipmentId ||
        cached.acceptanceId !== req.acceptanceId
      ) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different acceptance',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, value: cached };
    }

    const record = await deps.repo.findAcceptance(req.equipmentId, req.acceptanceId);
    if (!record) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'acceptance record not found',
          details: {
            equipmentId: req.equipmentId,
            acceptanceId: req.acceptanceId,
          },
        },
      };
    }

    let restoredAt: string;
    if (record.status === 'restored' && record.restoredAt) {
      restoredAt = record.restoredAt;
    } else {
      restoredAt = deps.clock.now().toISOString();
      await deps.repo.markRestored(req.equipmentId, req.acceptanceId, restoredAt);
    }

    const response: RestoreAcceptedResponse = {
      equipmentId: req.equipmentId,
      acceptanceId: req.acceptanceId,
      status: 'restored',
      restoredAt,
      idempotencyKey: req.idempotencyKey,
    };

    await deps.idempotency.set(req.idempotencyKey, response);
    return { ok: true, value: response };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: 'unexpected error while restoring acceptance',
        details: { traceId: randomUUID(), cause: err instanceof Error ? err.message : String(err) },
      },
    };
  }
}

export const handler = restoreAccepted;
