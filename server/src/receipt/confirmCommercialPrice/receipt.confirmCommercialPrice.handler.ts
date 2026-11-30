import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RECEIPT_NOT_FOUND'
  | 'RECEIPT_STATE_CONFLICT'
  | 'PRICE_ALREADY_CONFIRMED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INTERNAL_ERROR';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError };

export interface ConfirmCommercialPriceRequest {
  receiptId: string;
  commercialPrice: number;
  currency: string;
  idempotencyKey: string;
  operatorId: string;
  remark?: string;
}

export interface ConfirmCommercialPriceResponse {
  receiptId: string;
  commercialPrice: number;
  currency: string;
  status: 'COMMERCIAL_PRICE_CONFIRMED';
  confirmedAt: string;
  operatorId: string;
  idempotencyKey: string;
  replayed: boolean;
}

export interface ReceiptRecord {
  receiptId: string;
  status: 'DRAFT' | 'PENDING_COMMERCIAL_PRICE' | 'COMMERCIAL_PRICE_CONFIRMED' | 'CANCELLED';
  commercialPrice: number | null;
  currency: string | null;
  confirmedAt: string | null;
  operatorId: string | null;
  idempotencyKey: string | null;
}

export interface ReceiptRepo {
  findById(receiptId: string): Promise<ReceiptRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null>;
  confirmCommercialPrice(input: {
    receiptId: string;
    commercialPrice: number;
    currency: string;
    operatorId: string;
    idempotencyKey: string;
    confirmedAt: string;
  }): Promise<ReceiptRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: ReceiptRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const RECEIPT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(code: ApiErrorCode, message: string, details?: Record<string, unknown>): ApiResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

export function validateRequest(raw: unknown): ApiResult<ConfirmCommercialPriceRequest> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const { receiptId, commercialPrice, currency, idempotencyKey, operatorId, remark } = raw;

  if (typeof receiptId !== 'string' || !RECEIPT_ID_RE.test(receiptId)) {
    return fail('INVALID_ARGUMENT', 'receiptId is invalid', { field: 'receiptId' });
  }
  if (typeof commercialPrice !== 'number' || !Number.isFinite(commercialPrice) || commercialPrice < 0) {
    return fail('INVALID_ARGUMENT', 'commercialPrice must be a non-negative finite number', {
      field: 'commercialPrice',
    });
  }
  if (Math.round(commercialPrice * 100) !== commercialPrice * 100) {
    return fail('INVALID_ARGUMENT', 'commercialPrice supports at most 2 decimal places', {
      field: 'commercialPrice',
    });
  }
  if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) {
    return fail('INVALID_ARGUMENT', 'currency must be a 3-letter ISO code', { field: 'currency' });
  }
  if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is invalid', { field: 'idempotencyKey' });
  }
  if (typeof operatorId !== 'string' || operatorId.trim().length === 0) {
    return fail('INVALID_ARGUMENT', 'operatorId is required', { field: 'operatorId' });
  }
  if (remark !== undefined && (typeof remark !== 'string' || remark.length > 512)) {
    return fail('INVALID_ARGUMENT', 'remark must be a string up to 512 chars', { field: 'remark' });
  }

  const req: ConfirmCommercialPriceRequest = {
    receiptId,
    commercialPrice,
    currency,
    idempotencyKey,
    operatorId,
  };
  if (typeof remark === 'string') {
    req.remark = remark;
  }
  return { ok: true, data: req };
}

function toResponse(record: ReceiptRecord, replayed: boolean): ConfirmCommercialPriceResponse {
  return {
    receiptId: record.receiptId,
    commercialPrice: record.commercialPrice ?? 0,
    currency: record.currency ?? '',
    status: 'COMMERCIAL_PRICE_CONFIRMED',
    confirmedAt: record.confirmedAt ?? new Date(0).toISOString(),
    operatorId: record.operatorId ?? '',
    idempotencyKey: record.idempotencyKey ?? '',
    replayed,
  };
}

export async function confirmCommercialPrice(
  raw: unknown,
  deps: HandlerDeps,
): Promise<ApiResult<ConfirmCommercialPriceResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const clock: Clock = deps.clock ?? { now: () => new Date() };
  const idGen: IdGenerator = deps.idGen ?? { next: () => randomUUID() };

  try {
    const existingByKey = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existingByKey) {
      if (existingByKey.receiptId !== req.receiptId) {
        return fail('IDEMPOTENCY_KEY_REUSED', 'idempotencyKey already used by another receipt', {
          idempotencyKey: req.idempotencyKey,
        });
      }
      return { ok: true, data: toResponse(existingByKey, true) };
    }

    const receipt = await deps.repo.findById(req.receiptId);
    if (!receipt) {
      return fail('RECEIPT_NOT_FOUND', 'receipt not found', { receiptId: req.receiptId });
    }
    if (receipt.status === 'CANCELLED') {
      return fail('RECEIPT_STATE_CONFLICT', 'receipt is cancelled', { receiptId: req.receiptId });
    }
    if (receipt.status === 'COMMERCIAL_PRICE_CONFIRMED') {
      if (
        receipt.commercialPrice === req.commercialPrice &&
        receipt.currency === req.currency
      ) {
        return { ok: true, data: toResponse(receipt, true) };
      }
      return fail('PRICE_ALREADY_CONFIRMED', 'commercial price already confirmed with different value', {
        receiptId: req.receiptId,
      });
    }
    if (receipt.status !== 'PENDING_COMMERCIAL_PRICE' && receipt.status !== 'DRAFT') {
      return fail('RECEIPT_STATE_CONFLICT', 'receipt state does not allow price confirmation', {
        receiptId: req.receiptId,
        status: receipt.status,
      });
    }

    const confirmedAt = clock.now().toISOString();
    const updated = await deps.repo.confirmCommercialPrice({
      receiptId: req.receiptId,
      commercialPrice: req.commercialPrice,
      currency: req.currency,
      operatorId: req.operatorId,
      idempotencyKey: req.idempotencyKey,
      confirmedAt,
    });
    void idGen;
    return { ok: true, data: toResponse(updated, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}

export function createInMemoryReceiptRepo(seed: ReceiptRecord[] = []): ReceiptRepo {
  const store = new Map<string, ReceiptRecord>();
  for (const r of seed) {
    store.set(r.receiptId, { ...r });
  }
  return {
    async findById(receiptId: string): Promise<ReceiptRecord | null> {
      const found = store.get(receiptId);
      return found ? { ...found } : null;
    },
    async findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null> {
      for (const r of store.values()) {
        if (r.idempotencyKey === idempotencyKey) {
          return { ...r };
        }
      }
      return null;
    },
    async confirmCommercialPrice(input): Promise<ReceiptRecord> {
      const current = store.get(input.receiptId);
      if (!current) {
        throw new Error(`receipt ${input.receiptId} disappeared during update`);
      }
      const next: ReceiptRecord = {
        ...current,
        status: 'COMMERCIAL_PRICE_CONFIRMED',
        commercialPrice: input.commercialPrice,
        currency: input.currency,
        confirmedAt: input.confirmedAt,
        operatorId: input.operatorId,
        idempotencyKey: input.idempotencyKey,
      };
      store.set(input.receiptId, next);
      return { ...next };
    },
  };
}
