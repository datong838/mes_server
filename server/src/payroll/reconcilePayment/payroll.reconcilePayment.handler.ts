/**
 * payroll.reconcilePayment handler
 *
 * 分层：handler（入参校验 + 编排） / service（对账业务） / repo（幂等存取）
 * 全部收敛在本文件内，但职责边界清晰。
 */

export type PayrollReconcilePaymentStatus =
  | 'matched'
  | 'mismatched'
  | 'missing_in_ledger'
  | 'missing_in_payroll';

export interface PayrollReconcilePaymentEntry {
  employeeId: string;
  payrollAmountCents: number;
  ledgerAmountCents: number;
}

export interface PayrollReconcilePaymentRequest {
  tenantId: string;
  period: string;
  paymentBatchId: string;
  idempotencyKey: string;
  entries: PayrollReconcilePaymentEntry[];
}

export interface PayrollReconcilePaymentEntryResult {
  employeeId: string;
  payrollAmountCents: number;
  ledgerAmountCents: number;
  differenceCents: number;
  status: PayrollReconcilePaymentStatus;
}

export interface PayrollReconcilePaymentResponse {
  tenantId: string;
  period: string;
  paymentBatchId: string;
  idempotencyKey: string;
  reconciledAt: string;
  totalEntries: number;
  matchedCount: number;
  mismatchedCount: number;
  missingCount: number;
  results: PayrollReconcilePaymentEntryResult[];
}

export type PayrollReconcilePaymentErrorCode =
  | 'INVALID_INPUT'
  | 'EMPTY_ENTRIES'
  | 'DUPLICATE_EMPLOYEE'
  | 'REPO_FAILURE';

export interface PayrollReconcilePaymentError {
  code: PayrollReconcilePaymentErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type PayrollReconcilePaymentResult =
  | { ok: true; data: PayrollReconcilePaymentResponse }
  | { ok: false; error: PayrollReconcilePaymentError };

export interface PayrollReconcilePaymentRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PayrollReconcilePaymentResponse | null>;
  save(
    tenantId: string,
    idempotencyKey: string,
    response: PayrollReconcilePaymentResponse,
  ): Promise<void>;
}

export interface PayrollReconcilePaymentDeps {
  repo: PayrollReconcilePaymentRepo;
  now?: () => Date;
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
}

function invalid(message: string, details?: Record<string, unknown>): PayrollReconcilePaymentError {
  return details === undefined
    ? { code: 'INVALID_INPUT', message }
    : { code: 'INVALID_INPUT', message, details };
}

function validateEntry(
  raw: unknown,
  index: number,
): PayrollReconcilePaymentEntry | PayrollReconcilePaymentError {
  if (!isPlainObject(raw)) {
    return invalid(`entries[${index}] must be an object`, { index });
  }
  const employeeId = raw['employeeId'];
  const payrollAmountCents = raw['payrollAmountCents'];
  const ledgerAmountCents = raw['ledgerAmountCents'];

  if (!isNonEmptyString(employeeId)) {
    return invalid(`entries[${index}].employeeId must be a non-empty string`, { index });
  }
  if (!isFiniteInteger(payrollAmountCents)) {
    return invalid(`entries[${index}].payrollAmountCents must be an integer`, { index });
  }
  if (!isFiniteInteger(ledgerAmountCents)) {
    return invalid(`entries[${index}].ledgerAmountCents must be an integer`, { index });
  }

  return {
    employeeId,
    payrollAmountCents,
    ledgerAmountCents,
  };
}

function validate(
  input: unknown,
): PayrollReconcilePaymentRequest | PayrollReconcilePaymentError {
  if (!isPlainObject(input)) {
    return invalid('input must be an object');
  }

  const tenantId = input['tenantId'];
  const period = input['period'];
  const paymentBatchId = input['paymentBatchId'];
  const idempotencyKey = input['idempotencyKey'];
  const rawEntries = input['entries'];

  if (!isNonEmptyString(tenantId)) {
    return invalid('tenantId must be a non-empty string');
  }
  if (!isNonEmptyString(period)) {
    return invalid('period must be a non-empty string');
  }
  if (!isNonEmptyString(paymentBatchId)) {
    return invalid('paymentBatchId must be a non-empty string');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return invalid('idempotencyKey must be a non-empty string');
  }
  if (!Array.isArray(rawEntries)) {
    return invalid('entries must be an array');
  }
  if (rawEntries.length === 0) {
    return { code: 'EMPTY_ENTRIES', message: 'entries must not be empty' };
  }

  const entries: PayrollReconcilePaymentEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawEntries.length; i += 1) {
    const parsed = validateEntry(rawEntries[i], i);
    if (isPayrollReconcilePaymentError(parsed)) {
      return parsed;
    }
    if (seen.has(parsed.employeeId)) {
      return {
        code: 'DUPLICATE_EMPLOYEE',
        message: `duplicate employeeId in entries: ${parsed.employeeId}`,
        details: { employeeId: parsed.employeeId, index: i },
      };
    }
    seen.add(parsed.employeeId);
    entries.push(parsed);
  }

  return {
    tenantId,
    period,
    paymentBatchId,
    idempotencyKey,
    entries,
  };
}

function isPayrollReconcilePaymentError<T>(
  value: T | PayrollReconcilePaymentError,
): value is PayrollReconcilePaymentError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

/* ------------------------------------------------------------------ */
/* service                                                             */
/* ------------------------------------------------------------------ */

function classifyEntry(entry: PayrollReconcilePaymentEntry): PayrollReconcilePaymentEntryResult {
  const differenceCents = entry.payrollAmountCents - entry.ledgerAmountCents;
  let status: PayrollReconcilePaymentStatus;
  if (entry.payrollAmountCents === 0 && entry.ledgerAmountCents !== 0) {
    status = 'missing_in_payroll';
  } else if (entry.ledgerAmountCents === 0 && entry.payrollAmountCents !== 0) {
    status = 'missing_in_ledger';
  } else if (differenceCents === 0) {
    status = 'matched';
  } else {
    status = 'mismatched';
  }
  return {
    employeeId: entry.employeeId,
    payrollAmountCents: entry.payrollAmountCents,
    ledgerAmountCents: entry.ledgerAmountCents,
    differenceCents,
    status,
  };
}

function buildResponse(
  request: PayrollReconcilePaymentRequest,
  reconciledAt: string,
): PayrollReconcilePaymentResponse {
  const results = request.entries.map(classifyEntry);
  let matchedCount = 0;
  let mismatchedCount = 0;
  let missingCount = 0;
  for (const item of results) {
    if (item.status === 'matched') {
      matchedCount += 1;
    } else if (item.status === 'mismatched') {
      mismatchedCount += 1;
    } else {
      missingCount += 1;
    }
  }
  return {
    tenantId: request.tenantId,
    period: request.period,
    paymentBatchId: request.paymentBatchId,
    idempotencyKey: request.idempotencyKey,
    reconciledAt,
    totalEntries: results.length,
    matchedCount,
    mismatchedCount,
    missingCount,
    results,
  };
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export async function reconcilePayment(
  input: unknown,
  deps: PayrollReconcilePaymentDeps,
): Promise<PayrollReconcilePaymentResult> {
  const validated = validate(input);
  if (isPayrollReconcilePaymentError(validated)) {
    return { ok: false, error: validated };
  }

  const request = validated;
  const now = deps.now ?? (() => new Date());

  try {
    const existing = await deps.repo.findByIdempotencyKey(
      request.tenantId,
      request.idempotencyKey,
    );
    if (existing !== null) {
      return { ok: true, data: existing };
    }

    const response = buildResponse(request, now().toISOString());
    await deps.repo.save(request.tenantId, request.idempotencyKey, response);
    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown repository failure';
    return {
      ok: false,
      error: { code: 'REPO_FAILURE', message, details: { cause: message } },
    };
  }
}

/* ------------------------------------------------------------------ */
/* repo (in-memory)                                                    */
/* ------------------------------------------------------------------ */

export function createInMemoryPayrollReconcilePaymentRepo(): PayrollReconcilePaymentRepo {
  const store = new Map<string, PayrollReconcilePaymentResponse>();
  const keyOf = (tenantId: string, idempotencyKey: string): string =>
    `${tenantId}\u0000${idempotencyKey}`;

  return {
    async findByIdempotencyKey(
      tenantId: string,
      idempotencyKey: string,
    ): Promise<PayrollReconcilePaymentResponse | null> {
      const found = store.get(keyOf(tenantId, idempotencyKey));
      return found === undefined ? null : found;
    },
    async save(
      tenantId: string,
      idempotencyKey: string,
      response: PayrollReconcilePaymentResponse,
    ): Promise<void> {
      store.set(keyOf(tenantId, idempotencyKey), response);
    },
  };
}
