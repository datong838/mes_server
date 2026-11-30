import { randomUUID } from 'node:crypto';

export type PaymentAllocateStatus = 'allocated' | 'partial' | 'rejected';

export interface PaymentAllocateRequest {
  tenantId: string;
  paymentId: string;
  invoiceIds: string[];
  amount: number;
  currency: string;
  idempotencyKey: string;
}

export interface PaymentAllocateAllocation {
  invoiceId: string;
  amount: number;
}

export interface PaymentAllocateResponse {
  allocationId: string;
  paymentId: string;
  status: PaymentAllocateStatus;
  allocatedAmount: number;
  remainingAmount: number;
  currency: string;
  allocations: PaymentAllocateAllocation[];
  idempotentReplay: boolean;
  createdAt: string;
}

export type PaymentAllocateErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PAYMENT_NOT_FOUND'
  | 'INVOICE_NOT_FOUND'
  | 'CURRENCY_MISMATCH'
  | 'AMOUNT_EXCEEDS_PAYMENT'
  | 'IDEMPOTENCY_CONFLICT';

export class PaymentAllocateError extends Error {
  public readonly code: PaymentAllocateErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: PaymentAllocateErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'PaymentAllocateError';
    this.code = code;
    this.details = details;
  }
}

export interface PaymentRecord {
  paymentId: string;
  tenantId: string;
  amount: number;
  currency: string;
  allocatedAmount: number;
}

export interface InvoiceRecord {
  invoiceId: string;
  tenantId: string;
  amountDue: number;
  currency: string;
}

export interface AllocationRecord {
  allocationId: string;
  tenantId: string;
  paymentId: string;
  idempotencyKey: string;
  requestHash: string;
  response: PaymentAllocateResponse;
}

export interface PaymentAllocateRepo {
  getPayment(tenantId: string, paymentId: string): Promise<PaymentRecord | null>;
  getInvoices(tenantId: string, invoiceIds: string[]): Promise<InvoiceRecord[]>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<AllocationRecord | null>;
  saveAllocation(record: AllocationRecord): Promise<void>;
}

export interface PaymentAllocateDeps {
  repo: PaymentAllocateRepo;
  newId?: () => string;
  now?: () => Date;
}

const CURRENCY_RE = /^[A-Z]{3}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function hashRequest(req: PaymentAllocateRequest): string {
  const normalized = [
    req.tenantId,
    req.paymentId,
    req.currency,
    round2(req.amount).toFixed(2),
    [...req.invoiceIds].sort().join(','),
  ].join('|');
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function validateRequest(input: unknown): PaymentAllocateRequest {
  if (input == null || typeof input !== 'object') {
    throw new PaymentAllocateError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    throw new PaymentAllocateError('INVALID_ARGUMENT', 'tenantId is required');
  }
  if (!isNonEmptyString(raw.paymentId)) {
    throw new PaymentAllocateError('INVALID_ARGUMENT', 'paymentId is required');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    throw new PaymentAllocateError('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (!isNonEmptyString(raw.currency) || !CURRENCY_RE.test(raw.currency)) {
    throw new PaymentAllocateError('INVALID_ARGUMENT', 'currency must be a 3-letter ISO code');
  }
  if (!isPositiveFiniteNumber(raw.amount)) {
    throw new PaymentAllocateError('INVALID_ARGUMENT', 'amount must be a positive number');
  }
  if (!Array.isArray(raw.invoiceIds) || raw.invoiceIds.length === 0) {
    throw new PaymentAllocateError('INVALID_ARGUMENT', 'invoiceIds must be a non-empty array');
  }
  const invoiceIds: string[] = [];
  for (const item of raw.invoiceIds) {
    if (!isNonEmptyString(item)) {
      throw new PaymentAllocateError('INVALID_ARGUMENT', 'invoiceIds must contain non-empty strings');
    }
    if (!invoiceIds.includes(item)) {
      invoiceIds.push(item);
    }
  }

  return {
    tenantId: raw.tenantId,
    paymentId: raw.paymentId,
    invoiceIds,
    amount: round2(raw.amount),
    currency: raw.currency,
    idempotencyKey: raw.idempotencyKey,
  };
}

export async function allocatePayment(
  deps: PaymentAllocateDeps,
  input: unknown,
): Promise<PaymentAllocateResponse> {
  const req = validateRequest(input);
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());
  const requestHash = hashRequest(req);

  const existing = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new PaymentAllocateError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey already used with a different request payload',
        { idempotencyKey: req.idempotencyKey },
      );
    }
    return { ...existing.response, idempotentReplay: true };
  }

  const payment = await deps.repo.getPayment(req.tenantId, req.paymentId);
  if (!payment) {
    throw new PaymentAllocateError('PAYMENT_NOT_FOUND', 'payment not found', {
      paymentId: req.paymentId,
    });
  }
  if (payment.currency !== req.currency) {
    throw new PaymentAllocateError('CURRENCY_MISMATCH', 'payment currency mismatch', {
      expected: payment.currency,
      actual: req.currency,
    });
  }

  const available = round2(payment.amount - payment.allocatedAmount);
  if (req.amount > available) {
    throw new PaymentAllocateError('AMOUNT_EXCEEDS_PAYMENT', 'amount exceeds remaining payment balance', {
      available,
      requested: req.amount,
    });
  }

  const invoices = await deps.repo.getInvoices(req.tenantId, req.invoiceIds);
  const invoiceMap = new Map<string, InvoiceRecord>();
  for (const invoice of invoices) {
    invoiceMap.set(invoice.invoiceId, invoice);
  }
  for (const invoiceId of req.invoiceIds) {
    const invoice = invoiceMap.get(invoiceId);
    if (!invoice) {
      throw new PaymentAllocateError('INVOICE_NOT_FOUND', 'invoice not found', { invoiceId });
    }
    if (invoice.currency !== req.currency) {
      throw new PaymentAllocateError('CURRENCY_MISMATCH', 'invoice currency mismatch', {
        invoiceId,
        expected: invoice.currency,
        actual: req.currency,
      });
    }
  }

  const allocations: PaymentAllocateAllocation[] = [];
  let remaining = req.amount;
  for (const invoiceId of req.invoiceIds) {
    if (remaining <= 0) {
      break;
    }
    const invoice = invoiceMap.get(invoiceId);
    if (!invoice) {
      continue;
    }
    const take = round2(Math.min(remaining, invoice.amountDue));
    if (take <= 0) {
      continue;
    }
    allocations.push({ invoiceId, amount: take });
    remaining = round2(remaining - take);
  }

  const allocatedAmount = round2(req.amount - remaining);
  if (allocatedAmount <= 0) {
    throw new PaymentAllocateError('INVALID_ARGUMENT', 'no allocatable amount for given invoices');
  }

  const status: PaymentAllocateStatus = remaining > 0 ? 'partial' : 'allocated';
  const response: PaymentAllocateResponse = {
    allocationId: newId(),
    paymentId: req.paymentId,
    status,
    allocatedAmount,
    remainingAmount: remaining,
    currency: req.currency,
    allocations,
    idempotentReplay: false,
    createdAt: now().toISOString(),
  };

  await deps.repo.saveAllocation({
    allocationId: response.allocationId,
    tenantId: req.tenantId,
    paymentId: req.paymentId,
    idempotencyKey: req.idempotencyKey,
    requestHash,
    response,
  });

  return response;
}

export interface PaymentAllocateHandlerResult {
  ok: boolean;
  status: number;
  body: PaymentAllocateResponse | { code: PaymentAllocateErrorCode; message: string; details?: Record<string, unknown> };
}

export async function paymentAllocateHandler(
  deps: PaymentAllocateDeps,
  input: unknown,
): Promise<PaymentAllocateHandlerResult> {
  try {
    const body = await allocatePayment(deps, input);
    return { ok: true, status: 200, body };
  } catch (err) {
    if (err instanceof PaymentAllocateError) {
      const status = err.code === 'INVALID_ARGUMENT' ? 400 : err.code === 'IDEMPOTENCY_CONFLICT' ? 409 : 422;
      return { ok: false, status, body: { code: err.code, message: err.message, details: err.details } };
    }
    throw err;
  }
}
