import { randomUUID } from 'node:crypto';

export type ReceiptStatus = 'DRAFT' | 'CONFIRMED';

export interface ConfirmActualRequest {
  receiptId: string;
  actualQty: number;
  operatorId: string;
  idempotencyKey: string;
  remark?: string;
}

export interface ConfirmActualResponse {
  receiptId: string;
  status: ReceiptStatus;
  actualQty: number;
  confirmedAt: string;
  idempotencyKey: string;
}

export interface ReceiptRecord {
  receiptId: string;
  status: ReceiptStatus;
  actualQty: number;
  confirmedAt: string | null;
  idempotencyKey: string | null;
  remark: string | null;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RECEIPT_NOT_FOUND'
  | 'RECEIPT_ALREADY_CONFIRMED'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  code: ErrorCode;
  message: string;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): Result<ConfirmActualRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.receiptId) || !UUID_RE.test(raw.receiptId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'receiptId must be a valid UUID' } };
  }
  if (typeof raw.actualQty !== 'number' || !Number.isFinite(raw.actualQty) || raw.actualQty <= 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'actualQty must be a positive finite number' } };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' } };
  }

  return {
    ok: true,
    value: {
      receiptId: raw.receiptId,
      actualQty: raw.actualQty,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
      remark: raw.remark as string | undefined,
    },
  };
}

export interface ReceiptRepo {
  findById(receiptId: string): Promise<ReceiptRecord | null>;
  save(record: ReceiptRecord): Promise<void>;
}

export class InMemoryReceiptRepo implements ReceiptRepo {
  private readonly store = new Map<string, ReceiptRecord>();

  constructor(seed: ReceiptRecord[] = []) {
    for (const r of seed) {
      this.store.set(r.receiptId, { ...r });
    }
  }

  async findById(receiptId: string): Promise<ReceiptRecord | null> {
    const found = this.store.get(receiptId);
    return found ? { ...found } : null;
  }

  async save(record: ReceiptRecord): Promise<void> {
    this.store.set(record.receiptId, { ...record });
  }
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class ReceiptConfirmActualService {
  constructor(
    private readonly repo: ReceiptRepo,
    private readonly clock: Clock = systemClock,
  ) {}

  async confirmActual(input: unknown): Promise<Result<ConfirmActualResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    const existing = await this.repo.findById(req.receiptId);
    if (!existing) {
      return { ok: false, error: { code: 'RECEIPT_NOT_FOUND', message: `receipt ${req.receiptId} not found` } };
    }

    if (existing.status === 'CONFIRMED') {
      if (existing.idempotencyKey === req.idempotencyKey) {
        return {
          ok: true,
          value: {
            receiptId: existing.receiptId,
            status: existing.status,
            actualQty: existing.actualQty,
            confirmedAt: existing.confirmedAt ?? this.clock.now().toISOString(),
            idempotencyKey: req.idempotencyKey,
          },
        };
      }
      return {
        ok: false,
        error: {
          code: 'RECEIPT_ALREADY_CONFIRMED',
          message: `receipt ${req.receiptId} already confirmed with a different idempotencyKey`,
        },
      };
    }

    const confirmedAt = this.clock.now().toISOString();
    const updated: ReceiptRecord = {
      ...existing,
      status: 'CONFIRMED',
      actualQty: req.actualQty,
      confirmedAt,
      idempotencyKey: req.idempotencyKey,
      remark: req.remark ?? existing.remark,
    };
    await this.repo.save(updated);

    return {
      ok: true,
      value: {
        receiptId: updated.receiptId,
        status: updated.status,
        actualQty: updated.actualQty,
        confirmedAt,
        idempotencyKey: req.idempotencyKey,
      },
    };
  }
}

export interface HandlerContext {
  service: ReceiptConfirmActualService;
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

export async function receiptConfirmActualHandler(
  ctx: HandlerContext,
  rawInput: unknown,
): Promise<HandlerResponse> {
  const result = await ctx.service.confirmActual(rawInput);
  if (result.ok) {
    return {
      status: 200,
      body: {
        receiptId: result.value.receiptId,
        status: result.value.status,
        actualQty: result.value.actualQty,
        confirmedAt: result.value.confirmedAt,
        idempotencyKey: result.value.idempotencyKey,
      },
    };
  }

  const statusByCode: Record<ErrorCode, number> = {
    INVALID_ARGUMENT: 400,
    RECEIPT_NOT_FOUND: 404,
    RECEIPT_ALREADY_CONFIRMED: 409,
    IDEMPOTENCY_CONFLICT: 409,
  };

  return {
    status: statusByCode[result.error.code],
    body: { error: { code: result.error.code, message: result.error.message } },
  };
}

export function newReceiptId(): string {
  return randomUUID();
}
