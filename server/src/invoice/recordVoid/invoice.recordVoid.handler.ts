import { randomUUID } from 'node:crypto';

/** 发票作废请求 */
export interface RecordVoidRequest {
  invoiceId: string;
  reason: string;
  operatorId: string;
  idempotencyKey?: string;
}

/** 发票作废响应 */
export interface RecordVoidResponse {
  invoiceId: string;
  voidId: string;
  status: 'VOIDED';
  voidedAt: string;
  reason: string;
}

/** 发票记录（数据访问层返回的冻结表结构视图） */
export interface InvoiceRecord {
  invoiceId: string;
  tenantId: string;
  status: 'DRAFT' | 'ISSUED' | 'VOIDED';
  amountCents: number;
  voidedAt: string | null;
}

/** 幂等记录 */
export interface VoidIdempotencyRecord {
  idempotencyKey: string;
  invoiceId: string;
  voidId: string;
  voidedAt: string;
  reason: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVOICE_NOT_FOUND'
  | 'INVOICE_ALREADY_VOIDED'
  | 'INVOICE_NOT_VOIDABLE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

/** 数据访问层接口（repo） */
export interface InvoiceRepo {
  findById(invoiceId: string): Promise<InvoiceRecord | null>;
  findIdempotency(key: string): Promise<VoidIdempotencyRecord | null>;
  markVoided(
    invoiceId: string,
    voidId: string,
    voidedAt: string,
    reason: string,
  ): Promise<void>;
  saveIdempotency(record: VoidIdempotencyRecord): Promise<void>;
}

export interface HandlerDeps {
  repo: InvoiceRepo;
  newId?: () => string;
  now?: () => Date;
}

/** 泛型类型守卫：入参必须泛型化，避免收窄失败 */
export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  const error: HandlerError = details === undefined ? { code, message } : { code, message, details };
  return { ok: false, error };
}

/** 入参校验：返回规范化后的请求或错误 */
export function validateRequest(input: unknown): HandlerResult<RecordVoidRequest> {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.invoiceId)) {
    return fail('INVALID_ARGUMENT', 'invoiceId is required and must be a non-empty string');
  }
  if (!isNonEmptyString(raw.reason)) {
    return fail('INVALID_ARGUMENT', 'reason is required and must be a non-empty string');
  }
  if (raw.reason.trim().length > 500) {
    return fail('INVALID_ARGUMENT', 'reason must not exceed 500 characters');
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required and must be a non-empty string');
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string when provided');
  }
  const req: RecordVoidRequest = {
    invoiceId: raw.invoiceId.trim(),
    reason: raw.reason.trim(),
    operatorId: raw.operatorId.trim(),
  };
  if (isNonEmptyString(raw.idempotencyKey)) {
    req.idempotencyKey = raw.idempotencyKey.trim();
  }
  return { ok: true, data: req };
}

/** 业务编排：校验 → 幂等检查 → 状态检查 → 落库 */
export async function recordVoid(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RecordVoidResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    if (req.idempotencyKey !== undefined) {
      const existing = await deps.repo.findIdempotency(req.idempotencyKey);
      if (existing !== null) {
        if (existing.invoiceId !== req.invoiceId) {
          return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for another invoice', {
            idempotencyKey: req.idempotencyKey,
          });
        }
        return {
          ok: true,
          data: {
            invoiceId: existing.invoiceId,
            voidId: existing.voidId,
            status: 'VOIDED',
            voidedAt: existing.voidedAt,
            reason: existing.reason,
          },
        };
      }
    }

    const invoice = await deps.repo.findById(req.invoiceId);
    if (invoice === null) {
      return fail('INVOICE_NOT_FOUND', 'invoice not found', { invoiceId: req.invoiceId });
    }
    if (invoice.status === 'VOIDED') {
      return fail('INVOICE_ALREADY_VOIDED', 'invoice already voided', {
        invoiceId: req.invoiceId,
        voidedAt: invoice.voidedAt,
      });
    }
    if (invoice.status !== 'ISSUED') {
      return fail('INVOICE_NOT_VOIDABLE', 'only issued invoices can be voided', {
        invoiceId: req.invoiceId,
        status: invoice.status,
      });
    }

    const voidId = newId();
    const voidedAt = now().toISOString();
    await deps.repo.markVoided(req.invoiceId, voidId, voidedAt, req.reason);

    if (req.idempotencyKey !== undefined) {
      await deps.repo.saveIdempotency({
        idempotencyKey: req.idempotencyKey,
        invoiceId: req.invoiceId,
        voidId,
        voidedAt,
        reason: req.reason,
      });
    }

    return {
      ok: true,
      data: {
        invoiceId: req.invoiceId,
        voidId,
        status: 'VOIDED',
        voidedAt,
        reason: req.reason,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}

export const handler = recordVoid;
