import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface RecordAcceptanceRequest {
  quoteId: string;
  acceptanceNo: string;
  acceptedBy: string;
  acceptedAt: string;
  acceptedAmount: number;
  currency: string;
  remark?: string;
  idempotencyKey: string;
}

export interface RecordAcceptanceResponse {
  acceptanceId: string;
  quoteId: string;
  acceptanceNo: string;
  acceptedBy: string;
  acceptedAt: string;
  acceptedAmount: number;
  currency: string;
  status: 'RECORDED';
  idempotencyKey: string;
  createdAt: string;
}

export interface AcceptanceRecordRow {
  acceptance_id: string;
  quote_id: string;
  acceptance_no: string;
  accepted_by: string;
  accepted_at: string;
  accepted_amount: number;
  currency: string;
  remark: string | null;
  status: 'RECORDED';
  idempotency_key: string;
  created_at: string;
}

export interface AcceptanceRepo {
  findByIdempotencyKey(key: string): Promise<AcceptanceRecordRow | null>;
  insert(row: AcceptanceRecordRow): Promise<AcceptanceRecordRow>;
}

export interface QuoteRepo {
  exists(quoteId: string): Promise<boolean>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  acceptanceRepo: AcceptanceRepo;
  quoteRepo: QuoteRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validate(input: unknown): ApiResult<RecordAcceptanceRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const errors: Record<string, string> = {};

  if (!isNonEmptyString(raw.quoteId)) errors.quoteId = 'required non-empty string';
  if (!isNonEmptyString(raw.acceptanceNo)) errors.acceptanceNo = 'required non-empty string';
  if (!isNonEmptyString(raw.acceptedBy)) errors.acceptedBy = 'required non-empty string';
  if (!isNonEmptyString(raw.idempotencyKey)) errors.idempotencyKey = 'required non-empty string';

  if (!isNonEmptyString(raw.acceptedAt) || !ISO_DATE_RE.test(raw.acceptedAt)) {
    errors.acceptedAt = 'must be ISO-8601 UTC timestamp (e.g. 2024-01-01T00:00:00Z)';
  }

  if (typeof raw.acceptedAmount !== 'number' || !Number.isFinite(raw.acceptedAmount) || raw.acceptedAmount <= 0) {
    errors.acceptedAmount = 'must be a positive finite number';
  }

  if (!isNonEmptyString(raw.currency) || !CURRENCY_RE.test(raw.currency)) {
    errors.currency = 'must be 3-letter uppercase ISO-4217 code';
  }

  if (raw.remark !== undefined && raw.remark !== null && typeof raw.remark !== 'string') {
    errors.remark = 'must be a string when provided';
  }

  if (Object.keys(errors).length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'invalid request payload', details: errors },
    };
  }

  return {
    ok: true,
    data: {
      quoteId: (raw.quoteId as string).trim(),
      acceptanceNo: (raw.acceptanceNo as string).trim(),
      acceptedBy: (raw.acceptedBy as string).trim(),
      acceptedAt: raw.acceptedAt as string,
      acceptedAmount: raw.acceptedAmount as number,
      currency: raw.currency as string,
      remark: typeof raw.remark === 'string' ? raw.remark : undefined,
      idempotencyKey: (raw.idempotencyKey as string).trim(),
    },
  };
}

function toResponse(row: AcceptanceRecordRow): RecordAcceptanceResponse {
  return {
    acceptanceId: row.acceptance_id,
    quoteId: row.quote_id,
    acceptanceNo: row.acceptance_no,
    acceptedBy: row.accepted_by,
    acceptedAt: row.accepted_at,
    acceptedAmount: row.accepted_amount,
    currency: row.currency,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGen: IdGenerator = { next: () => randomUUID() };

export async function recordAcceptance(
  deps: HandlerDeps,
  input: unknown,
): Promise<ApiResult<RecordAcceptanceResponse>> {
  const parsed = validate(input);
  if (!parsed.ok) return parsed;
  const req = parsed.data;

  const clock = deps.clock ?? defaultClock;
  const idGen = deps.idGen ?? defaultIdGen;

  try {
    const existing = await deps.acceptanceRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (existing.quote_id !== req.quoteId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotency key already used for a different quote',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: toResponse(existing) };
    }

    const quoteExists = await deps.quoteRepo.exists(req.quoteId);
    if (!quoteExists) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'quote not found', details: { quoteId: req.quoteId } },
      };
    }

    const nowIso = clock.now().toISOString();
    const row: AcceptanceRecordRow = {
      acceptance_id: idGen.next(),
      quote_id: req.quoteId,
      acceptance_no: req.acceptanceNo,
      accepted_by: req.acceptedBy,
      accepted_at: req.acceptedAt,
      accepted_amount: req.acceptedAmount,
      currency: req.currency,
      remark: req.remark ?? null,
      status: 'RECORDED',
      idempotency_key: req.idempotencyKey,
      created_at: nowIso,
    };

    const inserted = await deps.acceptanceRepo.insert(row);
    return { ok: true, data: toResponse(inserted) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export const handler = recordAcceptance;
