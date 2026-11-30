import { randomUUID } from 'node:crypto';

export type AvailabilityStatus = 'AVAILABLE' | 'UNAVAILABLE';

export interface ChangeAvailabilityRequest {
  customerId: string;
  authorityId: string;
  availability: AvailabilityStatus;
  reason?: string;
  requestId?: string;
}

export interface ChangeAvailabilityResponse {
  authorityId: string;
  customerId: string;
  availability: AvailabilityStatus;
  previousAvailability: AvailabilityStatus;
  changedAt: string;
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

export interface CustomerAuthorityRecord {
  authorityId: string;
  customerId: string;
  availability: AvailabilityStatus;
  updatedAt: string;
}

export interface IdempotencyRecord {
  requestId: string;
  fingerprint: string;
  response: ChangeAvailabilityResponse;
}

export interface CustomerAuthorityRepo {
  findById(authorityId: string): Promise<CustomerAuthorityRecord | undefined>;
  updateAvailability(
    authorityId: string,
    availability: AvailabilityStatus,
    updatedAt: string,
  ): Promise<CustomerAuthorityRecord>;
}

export interface IdempotencyRepo {
  get(requestId: string): Promise<IdempotencyRecord | undefined>;
  put(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  authorityRepo: CustomerAuthorityRepo;
  idempotencyRepo: IdempotencyRepo;
  clock?: Clock;
}

const AVAILABILITY_VALUES: readonly AvailabilityStatus[] = [
  'AVAILABLE',
  'UNAVAILABLE',
];

const MAX_ID_LENGTH = 128;
const MAX_REASON_LENGTH = 512;

function isNonEmptyString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLen
  );
}

function isAvailability(value: unknown): value is AvailabilityStatus {
  return (
    typeof value === 'string' &&
    (AVAILABILITY_VALUES as readonly string[]).includes(value)
  );
}

function fingerprint(req: ChangeAvailabilityRequest): string {
  return JSON.stringify([
    req.customerId,
    req.authorityId,
    req.availability,
    req.reason ?? '',
  ]);
}

export function validateRequest(
  raw: unknown,
): HandlerResult<ChangeAvailabilityRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const body = raw as Record<string, unknown>;

  if (!isNonEmptyString(body.customerId, MAX_ID_LENGTH)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'customerId is required and must be a non-empty string',
        details: { field: 'customerId' },
      },
    };
  }
  if (!isNonEmptyString(body.authorityId, MAX_ID_LENGTH)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'authorityId is required and must be a non-empty string',
        details: { field: 'authorityId' },
      },
    };
  }
  if (!isAvailability(body.availability)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `availability must be one of ${AVAILABILITY_VALUES.join(', ')}`,
        details: { field: 'availability' },
      },
    };
  }
  if (
    body.reason !== undefined &&
    !isNonEmptyString(body.reason, MAX_REASON_LENGTH)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'reason must be a non-empty string when provided',
        details: { field: 'reason' },
      },
    };
  }
  if (
    body.requestId !== undefined &&
    !isNonEmptyString(body.requestId, MAX_ID_LENGTH)
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'requestId must be a non-empty string when provided',
        details: { field: 'requestId' },
      },
    };
  }

  const validated: ChangeAvailabilityRequest = {
    customerId: body.customerId,
    authorityId: body.authorityId,
    availability: body.availability,
  };
  if (typeof body.reason === 'string') {
    validated.reason = body.reason;
  }
  if (typeof body.requestId === 'string') {
    validated.requestId = body.requestId;
  }
  return { ok: true, value: validated };
}

export async function changeAvailability(
  deps: HandlerDeps,
  raw: unknown,
): Promise<HandlerResult<ChangeAvailabilityResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const clock = deps.clock ?? { now: () => new Date() };
  const requestId = req.requestId ?? randomUUID();
  const fp = fingerprint(req);

  const existing = await deps.idempotencyRepo.get(requestId);
  if (existing) {
    if (existing.fingerprint !== fp) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'requestId already used with a different payload',
          details: { requestId },
        },
      };
    }
    return {
      ok: true,
      value: { ...existing.response, idempotentReplay: true },
    };
  }

  const record = await deps.authorityRepo.findById(req.authorityId);
  if (!record) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'customer authority not found',
        details: { authorityId: req.authorityId },
      },
    };
  }
  if (record.customerId !== req.customerId) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: 'customer authority not found for given customer',
        details: { authorityId: req.authorityId, customerId: req.customerId },
      },
    };
  }

  const previousAvailability = record.availability;
  const changedAt = clock.now().toISOString();
  const updated = await deps.authorityRepo.updateAvailability(
    req.authorityId,
    req.availability,
    changedAt,
  );

  const response: ChangeAvailabilityResponse = {
    authorityId: updated.authorityId,
    customerId: updated.customerId,
    availability: updated.availability,
    previousAvailability,
    changedAt: updated.updatedAt,
    idempotentReplay: false,
  };

  await deps.idempotencyRepo.put({ requestId, fingerprint: fp, response });

  return { ok: true, value: response };
}

export function createInMemoryDeps(): HandlerDeps {
  const authorities = new Map<string, CustomerAuthorityRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    authorityRepo: {
      async findById(authorityId: string) {
        return authorities.get(authorityId);
      },
      async updateAvailability(authorityId, availability, updatedAt) {
        const current = authorities.get(authorityId);
        if (!current) {
          throw new Error(`authority ${authorityId} disappeared`);
        }
        const next: CustomerAuthorityRecord = {
          ...current,
          availability,
          updatedAt,
        };
        authorities.set(authorityId, next);
        return next;
      },
    },
    idempotencyRepo: {
      async get(requestId: string) {
        return idempotency.get(requestId);
      },
      async put(record: IdempotencyRecord) {
        idempotency.set(record.requestId, record);
      },
    },
  };
}

export function seedAuthority(
  deps: HandlerDeps,
  record: CustomerAuthorityRecord,
): void {
  const repo = deps.authorityRepo as CustomerAuthorityRepo & {
    __seed?: (r: CustomerAuthorityRecord) => void;
  };
  if (typeof repo.__seed === 'function') {
    repo.__seed(record);
  }
}
