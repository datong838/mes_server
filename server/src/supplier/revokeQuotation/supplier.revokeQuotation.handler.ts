import { randomUUID } from 'node:crypto';

export type QuotationStatus = 'draft' | 'submitted' | 'revoked' | 'accepted' | 'rejected';

export interface QuotationRecord {
  quotationId: string;
  supplierId: string;
  status: QuotationStatus;
  version: number;
  revokedAt: string | null;
  revokeReason: string | null;
}

export interface RevokeQuotationRequest {
  quotationId: string;
  supplierId: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface RevokeQuotationResponse {
  quotationId: string;
  status: QuotationStatus;
  version: number;
  revokedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CONFLICT_STATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface QuotationRepo {
  findById(quotationId: string): Promise<QuotationRecord | null>;
  save(record: QuotationRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<RevokeQuotationResponse | null>;
  put(key: string, response: RevokeQuotationResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  quotationRepo: QuotationRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const REVOCABLE_STATUSES: ReadonlySet<QuotationStatus> = new Set<QuotationStatus>([
  'draft',
  'submitted',
]);

const MAX_REASON_LENGTH = 500;
const MAX_ID_LENGTH = 128;

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function validateRequest(input: unknown): HandlerResult<RevokeQuotationRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.quotationId, MAX_ID_LENGTH)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'quotationId is required and must be a non-empty string',
        details: { field: 'quotationId' },
      },
    };
  }
  if (!isNonEmptyString(raw.supplierId, MAX_ID_LENGTH)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'supplierId is required and must be a non-empty string',
        details: { field: 'supplierId' },
      },
    };
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string' || raw.reason.length > MAX_REASON_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `reason must be a string of at most ${MAX_REASON_LENGTH} characters`,
          details: { field: 'reason' },
        },
      };
    }
  }
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null) {
    if (!isNonEmptyString(raw.idempotencyKey, MAX_ID_LENGTH)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'idempotencyKey must be a non-empty string when provided',
          details: { field: 'idempotencyKey' },
        },
      };
    }
  }

  const request: RevokeQuotationRequest = {
    quotationId: raw.quotationId,
    supplierId: raw.supplierId,
  };
  if (typeof raw.reason === 'string') {
    request.reason = raw.reason;
  }
  if (typeof raw.idempotencyKey === 'string') {
    request.idempotencyKey = raw.idempotencyKey;
  }
  return { ok: true, data: request };
}

function buildIdempotencyKey(request: RevokeQuotationRequest): string | null {
  if (!request.idempotencyKey) {
    return null;
  }
  return `supplier.revokeQuotation:${request.supplierId}:${request.quotationId}:${request.idempotencyKey}`;
}

export async function revokeQuotation(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<RevokeQuotationResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const request = validated.data;

  const idempotencyKey = buildIdempotencyKey(request);
  if (idempotencyKey) {
    const cached = await deps.idempotencyRepo.get(idempotencyKey);
    if (cached) {
      return { ok: true, data: { ...cached, idempotentReplay: true } };
    }
  }

  const record = await deps.quotationRepo.findById(request.quotationId);
  if (!record) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `quotation ${request.quotationId} not found`,
        details: { quotationId: request.quotationId },
      },
    };
  }
  if (record.supplierId !== request.supplierId) {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: 'quotation does not belong to the given supplier',
        details: { quotationId: request.quotationId },
      },
    };
  }

  if (record.status === 'revoked') {
    const revokedAt = record.revokedAt ?? deps.clock.now().toISOString();
    const replay: RevokeQuotationResponse = {
      quotationId: record.quotationId,
      status: 'revoked',
      version: record.version,
      revokedAt,
      idempotentReplay: true,
    };
    if (idempotencyKey) {
      await deps.idempotencyRepo.put(idempotencyKey, replay);
    }
    return { ok: true, data: replay };
  }

  if (!REVOCABLE_STATUSES.has(record.status)) {
    return {
      ok: false,
      error: {
        code: 'CONFLICT_STATE',
        message: `quotation in status ${record.status} cannot be revoked`,
        details: { quotationId: record.quotationId, status: record.status },
      },
    };
  }

  const revokedAt = deps.clock.now().toISOString();
  const updated: QuotationRecord = {
    ...record,
    status: 'revoked',
    version: record.version + 1,
    revokedAt,
    revokeReason: request.reason ?? null,
  };
  await deps.quotationRepo.save(updated);

  const response: RevokeQuotationResponse = {
    quotationId: updated.quotationId,
    status: 'revoked',
    version: updated.version,
    revokedAt,
    idempotentReplay: false,
  };
  if (idempotencyKey) {
    await deps.idempotencyRepo.put(idempotencyKey, response);
  }
  return { ok: true, data: response };
}

export function createInMemoryDeps(seed: QuotationRecord[] = []): HandlerDeps {
  const quotations = new Map<string, QuotationRecord>();
  for (const record of seed) {
    quotations.set(record.quotationId, { ...record });
  }
  const idempotency = new Map<string, RevokeQuotationResponse>();
  return {
    quotationRepo: {
      async findById(quotationId: string): Promise<QuotationRecord | null> {
        const found = quotations.get(quotationId);
        return found ? { ...found } : null;
      },
      async save(record: QuotationRecord): Promise<void> {
        quotations.set(record.quotationId, { ...record });
      },
    },
    idempotencyRepo: {
      async get(key: string): Promise<RevokeQuotationResponse | null> {
        const found = idempotency.get(key);
        return found ? { ...found } : null;
      },
      async put(key: string, response: RevokeQuotationResponse): Promise<void> {
        idempotency.set(key, { ...response });
      },
    },
    clock: {
      now(): Date {
        return new Date();
      },
    },
  };
}

export function newQuotationId(): string {
  return randomUUID();
}
