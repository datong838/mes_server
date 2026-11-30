import { randomUUID } from 'node:crypto';

export type QuoteStatus = 'draft' | 'active' | 'retired';

export interface QuoteRecord {
  quoteId: string;
  tenantId: string;
  status: QuoteStatus;
  version: number;
  retiredAt: string | null;
  retireReason: string | null;
}

export interface RetireQuoteRequest {
  quoteId: string;
  tenantId: string;
  reason?: string;
  expectedVersion?: number;
  idempotencyKey?: string;
}

export interface RetireQuoteResponse {
  quoteId: string;
  tenantId: string;
  status: QuoteStatus;
  version: number;
  retiredAt: string;
  retireReason: string | null;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'QUOTE_NOT_FOUND'
  | 'QUOTE_ALREADY_RETIRED'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface ApiError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface QuoteRepo {
  findById(tenantId: string, quoteId: string): Promise<QuoteRecord | null>;
  save(record: QuoteRecord): Promise<void>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<RetireQuoteResponse | null>;
  put(tenantId: string, key: string, response: RetireQuoteResponse): Promise<void>;
}

export interface RetireDeps {
  quoteRepo: QuoteRepo;
  idempotencyRepo: IdempotencyRepo;
  now: () => Date;
}

const MAX_REASON_LENGTH = 512;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): ApiResult<RetireQuoteRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.quoteId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'quoteId is required', details: { field: 'quoteId' } } };
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } } };
  }
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reason must be a string', details: { field: 'reason' } } };
    }
    if (raw.reason.length > MAX_REASON_LENGTH) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `reason exceeds ${MAX_REASON_LENGTH} characters`, details: { field: 'reason' } } };
    }
  }
  if (raw.expectedVersion !== undefined && raw.expectedVersion !== null) {
    if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 1) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer', details: { field: 'expectedVersion' } } };
    }
  }
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null) {
    if (!isNonEmptyString(raw.idempotencyKey) || raw.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `idempotencyKey must be a non-empty string up to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`, details: { field: 'idempotencyKey' } } };
    }
  }

  const req: RetireQuoteRequest = {
    quoteId: raw.quoteId.trim(),
    tenantId: raw.tenantId.trim(),
  };
  if (typeof raw.reason === 'string') {
    req.reason = raw.reason;
  }
  if (typeof raw.expectedVersion === 'number') {
    req.expectedVersion = raw.expectedVersion;
  }
  if (typeof raw.idempotencyKey === 'string') {
    req.idempotencyKey = raw.idempotencyKey.trim();
  }
  return { ok: true, data: req };
}

export async function retireQuote(input: unknown, deps: RetireDeps): Promise<ApiResult<RetireQuoteResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  if (req.idempotencyKey !== undefined) {
    const cached = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
    if (cached !== null) {
      if (cached.quoteId !== req.quoteId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different quote',
            details: { idempotencyKey: req.idempotencyKey, existingQuoteId: cached.quoteId },
          },
        };
      }
      return { ok: true, data: { ...cached, idempotentReplay: true } };
    }
  }

  const record = await deps.quoteRepo.findById(req.tenantId, req.quoteId);
  if (record === null) {
    return { ok: false, error: { code: 'QUOTE_NOT_FOUND', message: 'quote not found', details: { quoteId: req.quoteId } } };
  }
  if (record.status === 'retired') {
    return {
      ok: false,
      error: {
        code: 'QUOTE_ALREADY_RETIRED',
        message: 'quote is already retired',
        details: { quoteId: req.quoteId, retiredAt: record.retiredAt },
      },
    };
  }
  if (req.expectedVersion !== undefined && req.expectedVersion !== record.version) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'quote version mismatch',
        details: { expectedVersion: req.expectedVersion, actualVersion: record.version },
      },
    };
  }

  const retiredAt = deps.now().toISOString();
  const updated: QuoteRecord = {
    ...record,
    status: 'retired',
    version: record.version + 1,
    retiredAt,
    retireReason: req.reason ?? null,
  };
  await deps.quoteRepo.save(updated);

  const response: RetireQuoteResponse = {
    quoteId: updated.quoteId,
    tenantId: updated.tenantId,
    status: updated.status,
    version: updated.version,
    retiredAt,
    retireReason: updated.retireReason,
    idempotentReplay: false,
  };

  if (req.idempotencyKey !== undefined) {
    await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);
  }

  return { ok: true, data: response };
}

export interface HandlerContext {
  requestId?: string;
}

export interface HandlerResult {
  status: number;
  body: unknown;
  requestId: string;
}

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  QUOTE_NOT_FOUND: 404,
  QUOTE_ALREADY_RETIRED: 409,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
};

export async function handleRetireQuote(
  input: unknown,
  deps: RetireDeps,
  ctx: HandlerContext = {},
): Promise<HandlerResult> {
  const requestId = ctx.requestId ?? randomUUID();
  const result = await retireQuote(input, deps);
  if (result.ok) {
    return { status: 200, body: result.data, requestId };
  }
  return {
    status: STATUS_BY_CODE[result.error.code],
    body: { error: result.error, requestId },
    requestId,
  };
}

export class InMemoryQuoteRepo implements QuoteRepo {
  private readonly store = new Map<string, QuoteRecord>();

  private key(tenantId: string, quoteId: string): string {
    return `${tenantId}::${quoteId}`;
  }

  seed(record: QuoteRecord): void {
    this.store.set(this.key(record.tenantId, record.quoteId), { ...record });
  }

  async findById(tenantId: string, quoteId: string): Promise<QuoteRecord | null> {
    const found = this.store.get(this.key(tenantId, quoteId));
    return found === undefined ? null : { ...found };
  }

  async save(record: QuoteRecord): Promise<void> {
    this.store.set(this.key(record.tenantId, record.quoteId), { ...record });
  }
}

export class InMemoryIdempotencyRepo implements IdempotencyRepo {
  private readonly store = new Map<string, RetireQuoteResponse>();

  private key(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  async get(tenantId: string, key: string): Promise<RetireQuoteResponse | null> {
    const found = this.store.get(this.key(tenantId, key));
    return found === undefined ? null : { ...found };
  }

  async put(tenantId: string, key: string, response: RetireQuoteResponse): Promise<void> {
    this.store.set(this.key(tenantId, key), { ...response });
  }
}
