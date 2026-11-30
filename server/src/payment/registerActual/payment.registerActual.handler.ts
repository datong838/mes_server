import { randomUUID } from 'node:crypto';

export type PaymentMethod = 'CASH' | 'BANK_TRANSFER' | 'CHECK' | 'CARD' | 'OTHER';

export interface RegisterActualRequest {
  readonly paymentId: string;
  readonly actualAmount: number;
  readonly currency: string;
  readonly paidAt: string;
  readonly method: PaymentMethod;
  readonly reference?: string;
  readonly remark?: string;
  readonly idempotencyKey: string;
}

export interface RegisterActualResponse {
  readonly paymentId: string;
  readonly actualAmount: number;
  readonly currency: string;
  readonly paidAt: string;
  readonly method: PaymentMethod;
  readonly status: 'REGISTERED';
  readonly registeredAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PAYMENT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'AMOUNT_OUT_OF_RANGE';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface PaymentRecord {
  readonly paymentId: string;
  readonly expectedAmount: number;
  readonly currency: string;
  readonly status: 'PENDING' | 'REGISTERED';
}

export interface ActualRegistrationRecord {
  readonly paymentId: string;
  readonly actualAmount: number;
  readonly currency: string;
  readonly paidAt: string;
  readonly method: PaymentMethod;
  readonly reference?: string;
  readonly remark?: string;
  readonly registeredAt: string;
}

export interface PaymentRepo {
  findPayment(paymentId: string): Promise<PaymentRecord | undefined>;
  findRegistrationByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ActualRegistrationRecord | undefined>;
  saveRegistration(
    idempotencyKey: string,
    record: ActualRegistrationRecord,
  ): Promise<void>;
}

export interface PaymentService {
  registerActual(
    req: RegisterActualRequest,
  ): Promise<HandlerResult<RegisterActualResponse>>;
}

const PAYMENT_METHODS: readonly PaymentMethod[] = [
  'CASH',
  'BANK_TRANSFER',
  'CHECK',
  'CARD',
  'OTHER',
];

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const ISO_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const MAX_AMOUNT = 1_000_000_000_000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function invalid(message: string, details?: Record<string, unknown>): HandlerError {
  return details === undefined
    ? { code: 'INVALID_ARGUMENT', message }
    : { code: 'INVALID_ARGUMENT', message, details };
}

export function validateRegisterActualRequest(
  input: unknown,
): HandlerResult<RegisterActualRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: invalid('request body must be an object') };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['paymentId'])) {
    return { ok: false, error: invalid('paymentId is required') };
  }
  if (typeof raw['actualAmount'] !== 'number' || !Number.isFinite(raw['actualAmount'])) {
    return { ok: false, error: invalid('actualAmount must be a finite number') };
  }
  if (raw['actualAmount'] <= 0 || raw['actualAmount'] > MAX_AMOUNT) {
    return {
      ok: false,
      error: {
        code: 'AMOUNT_OUT_OF_RANGE',
        message: `actualAmount must be in (0, ${MAX_AMOUNT}]`,
        details: { actualAmount: raw['actualAmount'] },
      },
    };
  }
  if (!isNonEmptyString(raw['currency']) || !CURRENCY_PATTERN.test(raw['currency'])) {
    return { ok: false, error: invalid('currency must be a 3-letter ISO code') };
  }
  if (!isNonEmptyString(raw['paidAt']) || !isValidIsoDate(raw['paidAt'])) {
    return { ok: false, error: invalid('paidAt must be an ISO-8601 datetime') };
  }
  if (
    !isNonEmptyString(raw['method']) ||
    !PAYMENT_METHODS.includes(raw['method'] as PaymentMethod)
  ) {
    return {
      ok: false,
      error: invalid('method is invalid', { allowed: PAYMENT_METHODS }),
    };
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return { ok: false, error: invalid('idempotencyKey is required') };
  }
  if (raw['reference'] !== undefined && typeof raw['reference'] !== 'string') {
    return { ok: false, error: invalid('reference must be a string') };
  }
  if (raw['remark'] !== undefined && typeof raw['remark'] !== 'string') {
    return { ok: false, error: invalid('remark must be a string') };
  }

  const req: RegisterActualRequest = {
    paymentId: raw['paymentId'],
    actualAmount: raw['actualAmount'],
    currency: raw['currency'],
    paidAt: raw['paidAt'],
    method: raw['method'] as PaymentMethod,
    idempotencyKey: raw['idempotencyKey'],
    ...(typeof raw['reference'] === 'string' ? { reference: raw['reference'] } : {}),
    ...(typeof raw['remark'] === 'string' ? { remark: raw['remark'] } : {}),
  };
  return { ok: true, value: req };
}

export function createPaymentService(repo: PaymentRepo): PaymentService {
  return {
    async registerActual(
      req: RegisterActualRequest,
    ): Promise<HandlerResult<RegisterActualResponse>> {
      const existing = await repo.findRegistrationByIdempotencyKey(req.idempotencyKey);
      if (existing !== undefined) {
        if (
          existing.paymentId !== req.paymentId ||
          existing.actualAmount !== req.actualAmount ||
          existing.currency !== req.currency
        ) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey already used with different payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return {
          ok: true,
          value: {
            paymentId: existing.paymentId,
            actualAmount: existing.actualAmount,
            currency: existing.currency,
            paidAt: existing.paidAt,
            method: existing.method,
            status: 'REGISTERED',
            registeredAt: existing.registeredAt,
            idempotentReplay: true,
          },
        };
      }

      const payment = await repo.findPayment(req.paymentId);
      if (payment === undefined) {
        return {
          ok: false,
          error: {
            code: 'PAYMENT_NOT_FOUND',
            message: 'payment not found',
            details: { paymentId: req.paymentId },
          },
        };
      }
      if (payment.currency !== req.currency) {
        return {
          ok: false,
          error: invalid('currency does not match payment currency', {
            expected: payment.currency,
            actual: req.currency,
          }),
        };
      }

      const registeredAt = new Date().toISOString();
      const record: ActualRegistrationRecord = {
        paymentId: req.paymentId,
        actualAmount: req.actualAmount,
        currency: req.currency,
        paidAt: req.paidAt,
        method: req.method,
        registeredAt,
        ...(req.reference !== undefined ? { reference: req.reference } : {}),
        ...(req.remark !== undefined ? { remark: req.remark } : {}),
      };
      await repo.saveRegistration(req.idempotencyKey, record);

      return {
        ok: true,
        value: {
          paymentId: record.paymentId,
          actualAmount: record.actualAmount,
          currency: record.currency,
          paidAt: record.paidAt,
          method: record.method,
          status: 'REGISTERED',
          registeredAt: record.registeredAt,
          idempotentReplay: false,
        },
      };
    },
  };
}

export interface RegisterActualHandlerDeps {
  readonly repo: PaymentRepo;
  readonly now?: () => Date;
  readonly newTraceId?: () => string;
}

export interface HandlerEnvelope {
  readonly traceId: string;
  readonly result: HandlerResult<RegisterActualResponse>;
}

export function createRegisterActualHandler(deps: RegisterActualHandlerDeps) {
  const service = createPaymentService(deps.repo);
  const newTraceId = deps.newTraceId ?? (() => randomUUID());

  return async function handleRegisterActual(
    input: unknown,
  ): Promise<HandlerEnvelope> {
    const traceId = newTraceId();
    const validated = validateRegisterActualRequest(input);
    if (!validated.ok) {
      return { traceId, result: validated };
    }
    const result = await service.registerActual(validated.value);
    return { traceId, result };
  };
}
