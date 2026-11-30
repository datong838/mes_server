import { randomUUID } from 'node:crypto';

export type CustomerAuthorityStatus = 'ACTIVE' | 'INACTIVE';

export interface ActivateRequest {
  customerId: string;
  authorityId: string;
  operatorId: string;
  requestId?: string;
  effectiveAt?: string;
}

export interface ActivateResponse {
  authorityId: string;
  customerId: string;
  status: CustomerAuthorityStatus;
  activatedAt: string;
  idempotent: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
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

export interface CustomerAuthorityRecord {
  authorityId: string;
  customerId: string;
  status: CustomerAuthorityStatus;
  activatedAt: string | null;
  version: number;
}

export interface IdempotencyRecord {
  requestId: string;
  authorityId: string;
  response: ActivateResponse;
}

export interface CustomerAuthorityRepo {
  findById(authorityId: string): Promise<CustomerAuthorityRecord | null>;
  findIdempotency(requestId: string): Promise<IdempotencyRecord | null>;
  activate(
    authorityId: string,
    activatedAt: string,
    expectedVersion: number,
  ): Promise<CustomerAuthorityRecord>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

export class InMemoryCustomerAuthorityRepo implements CustomerAuthorityRepo {
  private readonly authorities = new Map<string, CustomerAuthorityRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  constructor(seed: CustomerAuthorityRecord[] = []) {
    for (const record of seed) {
      this.authorities.set(record.authorityId, { ...record });
    }
  }

  async findById(authorityId: string): Promise<CustomerAuthorityRecord | null> {
    const found = this.authorities.get(authorityId);
    return found ? { ...found } : null;
  }

  async findIdempotency(requestId: string): Promise<IdempotencyRecord | null> {
    const found = this.idempotency.get(requestId);
    return found ? { ...found, response: { ...found.response } } : null;
  }

  async activate(
    authorityId: string,
    activatedAt: string,
    expectedVersion: number,
  ): Promise<CustomerAuthorityRecord> {
    const current = this.authorities.get(authorityId);
    if (!current) {
      throw new Error(`authority ${authorityId} not found`);
    }
    if (current.version !== expectedVersion) {
      throw new Error(`authority ${authorityId} version conflict`);
    }
    const updated: CustomerAuthorityRecord = {
      ...current,
      status: 'ACTIVE',
      activatedAt,
      version: current.version + 1,
    };
    this.authorities.set(authorityId, updated);
    return { ...updated };
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.requestId, {
      ...record,
      response: { ...record.response },
    });
  }
}

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): Result<ActivateRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.customerId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'customerId is required', details: { field: 'customerId' } },
    };
  }
  if (!isNonEmptyString(raw.authorityId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'authorityId is required', details: { field: 'authorityId' } },
    };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } },
    };
  }
  if (raw.requestId !== undefined && !isNonEmptyString(raw.requestId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string', details: { field: 'requestId' } },
    };
  }
  if (raw.effectiveAt !== undefined) {
    if (!isNonEmptyString(raw.effectiveAt) || !ISO_8601.test(raw.effectiveAt)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'effectiveAt must be ISO-8601', details: { field: 'effectiveAt' } },
      };
    }
  }
  return {
    ok: true,
    value: {
      customerId: raw.customerId,
      authorityId: raw.authorityId,
      operatorId: raw.operatorId,
      requestId: isNonEmptyString(raw.requestId) ? raw.requestId : undefined,
      effectiveAt: isNonEmptyString(raw.effectiveAt) ? raw.effectiveAt : undefined,
    },
  };
}

export class CustomerAuthorityActivateService {
  constructor(private readonly repo: CustomerAuthorityRepo) {}

  async activate(input: unknown): Promise<Result<ActivateResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;
    const requestId = req.requestId ?? randomUUID();

    const existing = await this.repo.findIdempotency(requestId);
    if (existing) {
      if (existing.authorityId !== req.authorityId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'requestId already used for a different authority',
            details: { requestId, authorityId: req.authorityId },
          },
        };
      }
      return { ok: true, value: { ...existing.response, idempotent: true } };
    }

    const record = await this.repo.findById(req.authorityId);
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
          code: 'CONFLICT',
          message: 'authority does not belong to the given customer',
          details: { authorityId: req.authorityId, customerId: req.customerId },
        },
      };
    }

    const activatedAt = req.effectiveAt ?? new Date().toISOString();

    if (record.status === 'ACTIVE') {
      const response: ActivateResponse = {
        authorityId: record.authorityId,
        customerId: record.customerId,
        status: 'ACTIVE',
        activatedAt: record.activatedAt ?? activatedAt,
        idempotent: true,
      };
      await this.repo.saveIdempotency({ requestId, authorityId: record.authorityId, response });
      return { ok: true, value: response };
    }

    let updated: CustomerAuthorityRecord;
    try {
      updated = await this.repo.activate(record.authorityId, activatedAt, record.version);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'concurrent modification detected',
          details: { authorityId: record.authorityId, reason: err instanceof Error ? err.message : String(err) },
        },
      };
    }

    const response: ActivateResponse = {
      authorityId: updated.authorityId,
      customerId: updated.customerId,
      status: updated.status,
      activatedAt: updated.activatedAt ?? activatedAt,
      idempotent: false,
    };
    await this.repo.saveIdempotency({ requestId, authorityId: updated.authorityId, response });
    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  body: unknown;
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export function createActivateHandler(
  service: CustomerAuthorityActivateService,
): (ctx: HandlerContext) => Promise<HandlerResult> {
  return async (ctx: HandlerContext): Promise<HandlerResult> => {
    const result = await service.activate(ctx.body);
    if (result.ok) {
      return { status: 200, body: { ...result.value } };
    }
    const statusByCode: Record<ErrorCode, number> = {
      INVALID_ARGUMENT: 400,
      NOT_FOUND: 404,
      CONFLICT: 409,
      INTERNAL: 500,
    };
    return {
      status: statusByCode[result.error.code],
      body: {
        error: {
          code: result.error.code,
          message: result.error.message,
          details: result.error.details ?? {},
        },
      },
    };
  };
}
