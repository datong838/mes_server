import { createHash } from 'node:crypto';

export type PaymentRecordCorrectionRequest = {
  tenantId: string;
  paymentId: string;
  correctionId: string;
  reason: string;
  correctedAmount: number;
  currency: string;
  operatorId: string;
  idempotencyKey: string;
};

export type PaymentRecordCorrectionResponse = {
  correctionId: string;
  paymentId: string;
  status: 'APPLIED' | 'DUPLICATE';
  correctedAmount: number;
  currency: string;
  appliedAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PAYMENT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export type PaymentRecord = {
  paymentId: string;
  tenantId: string;
  amount: number;
  currency: string;
  status: 'SETTLED' | 'PENDING' | 'REFUNDED';
};

export type CorrectionRecord = {
  correctionId: string;
  paymentId: string;
  tenantId: string;
  reason: string;
  correctedAmount: number;
  currency: string;
  operatorId: string;
  idempotencyKey: string;
  appliedAt: string;
};

export interface PaymentRepo {
  findPayment(tenantId: string, paymentId: string): Promise<PaymentRecord | null>;
}

export interface CorrectionRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CorrectionRecord | null>;
  insertCorrection(record: CorrectionRecord): Promise<void>;
}

export type Clock = () => Date;

export type HandlerDeps = {
  paymentRepo: PaymentRepo;
  correctionRepo: CorrectionRepo;
  clock?: Clock;
};

const CURRENCY_RE = /^[A-Z]{3}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validate(input: unknown): HandlerResult<PaymentRecordCorrectionRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.paymentId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'paymentId is required' };
  }
  if (!isNonEmptyString(raw.correctionId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'correctionId is required' };
  }
  if (!isNonEmptyString(raw.reason)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason is required' };
  }
  if (!isFiniteNumber(raw.correctedAmount) || raw.correctedAmount <= 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'correctedAmount must be a positive number' };
  }
  if (!isNonEmptyString(raw.currency) || !CURRENCY_RE.test(raw.currency)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'currency must be ISO-4217 3-letter code' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  return {
    ok: true,
    value: {
      tenantId: raw.tenantId,
      paymentId: raw.paymentId,
      correctionId: raw.correctionId,
      reason: raw.reason,
      correctedAmount: raw.correctedAmount,
      currency: raw.currency,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

function fingerprint(req: PaymentRecordCorrectionRequest): string {
  const canonical = [
    req.tenantId,
    req.paymentId,
    req.correctionId,
    req.reason,
    req.correctedAmount.toFixed(4),
    req.currency,
    req.operatorId,
  ].join('|');
  return createHash('sha256').update(canonical).digest('hex');
}

function toResponse(record: CorrectionRecord, status: 'APPLIED' | 'DUPLICATE'): PaymentRecordCorrectionResponse {
  return {
    correctionId: record.correctionId,
    paymentId: record.paymentId,
    status,
    correctedAmount: record.correctedAmount,
    currency: record.currency,
    appliedAt: record.appliedAt,
  };
}

export function createRecordCorrectionHandler(
  deps: HandlerDeps,
): (input: unknown) => Promise<HandlerResult<PaymentRecordCorrectionResponse>> {
  const clock: Clock = deps.clock ?? (() => new Date());

  return async function handle(input: unknown): Promise<HandlerResult<PaymentRecordCorrectionResponse>> {
    const validated = validate(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    try {
      const existing = await deps.correctionRepo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
      if (existing) {
        if (fingerprint(req) !== fingerprint({
          tenantId: existing.tenantId,
          paymentId: existing.paymentId,
          correctionId: existing.correctionId,
          reason: existing.reason,
          correctedAmount: existing.correctedAmount,
          currency: existing.currency,
          operatorId: existing.operatorId,
          idempotencyKey: existing.idempotencyKey,
        })) {
          return {
            ok: false,
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey reused with different payload',
          };
        }
        return { ok: true, value: toResponse(existing, 'DUPLICATE') };
      }

      const payment = await deps.paymentRepo.findPayment(req.tenantId, req.paymentId);
      if (!payment) {
        return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'payment not found for tenant' };
      }
      if (payment.currency !== req.currency) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          message: 'currency mismatch with original payment',
        };
      }

      const record: CorrectionRecord = {
        correctionId: req.correctionId,
        paymentId: req.paymentId,
        tenantId: req.tenantId,
        reason: req.reason,
        correctedAmount: req.correctedAmount,
        currency: req.currency,
        operatorId: req.operatorId,
        idempotencyKey: req.idempotencyKey,
        appliedAt: clock().toISOString(),
      };

      await deps.correctionRepo.insertCorrection(record);
      return { ok: true, value: toResponse(record, 'APPLIED') };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}
