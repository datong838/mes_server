import { randomUUID } from 'node:crypto';

export type PayrollAdjustAction = 'increase' | 'decrease' | 'set';

export interface PayrollAdjustRequest {
  tenantId: string;
  period: string;
  employeeId: string;
  itemCode: string;
  action: PayrollAdjustAction;
  amount: number;
  reason: string;
  requestId?: string;
}

export interface PayrollAdjustRecord {
  id: string;
  tenantId: string;
  period: string;
  employeeId: string;
  itemCode: string;
  action: PayrollAdjustAction;
  amount: number;
  reason: string;
  requestId: string;
  createdAt: string;
}

export interface PayrollAdjustResponse {
  ok: true;
  data: PayrollAdjustRecord;
  idempotent: boolean;
}

export interface PayrollAdjustError {
  ok: false;
  code: PayrollAdjustErrorCode;
  message: string;
}

export type PayrollAdjustErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export type PayrollAdjustResult = PayrollAdjustResponse | PayrollAdjustError;

export interface PayrollAdjustRepo {
  findByIdempotencyKey(tenantId: string, requestId: string): Promise<PayrollAdjustRecord | null>;
  insert(record: PayrollAdjustRecord): Promise<PayrollAdjustRecord>;
}

export interface PayrollAdjustDeps {
  repo: PayrollAdjustRepo;
  now?: () => Date;
  newId?: () => string;
}

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ACTIONS: readonly PayrollAdjustAction[] = ['increase', 'decrease', 'set'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function fail(code: PayrollAdjustErrorCode, message: string): PayrollAdjustError {
  return { ok: false, code, message };
}

export function validatePayrollAdjustRequest(input: unknown):
  | { ok: true; value: PayrollAdjustRequest }
  | PayrollAdjustError {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['tenantId'])) {
    return fail('INVALID_ARGUMENT', 'tenantId is required');
  }
  if (!isNonEmptyString(raw['period']) || !PERIOD_RE.test(raw['period'])) {
    return fail('INVALID_ARGUMENT', 'period must match YYYY-MM');
  }
  if (!isNonEmptyString(raw['employeeId'])) {
    return fail('INVALID_ARGUMENT', 'employeeId is required');
  }
  if (!isNonEmptyString(raw['itemCode'])) {
    return fail('INVALID_ARGUMENT', 'itemCode is required');
  }
  if (!isNonEmptyString(raw['action']) || !ACTIONS.includes(raw['action'] as PayrollAdjustAction)) {
    return fail('INVALID_ARGUMENT', 'action must be one of increase|decrease|set');
  }
  if (!isFiniteNumber(raw['amount'])) {
    return fail('INVALID_ARGUMENT', 'amount must be a finite number');
  }
  if (raw['action'] !== 'set' && (raw['amount'] as number) <= 0) {
    return fail('INVALID_ARGUMENT', 'amount must be positive for increase/decrease');
  }
  if (!isNonEmptyString(raw['reason'])) {
    return fail('INVALID_ARGUMENT', 'reason is required');
  }
  if (raw['requestId'] !== undefined && !isNonEmptyString(raw['requestId'])) {
    return fail('INVALID_ARGUMENT', 'requestId must be a non-empty string when provided');
  }

  return {
    ok: true,
    value: {
      tenantId: raw['tenantId'],
      period: raw['period'],
      employeeId: raw['employeeId'],
      itemCode: raw['itemCode'],
      action: raw['action'] as PayrollAdjustAction,
      amount: raw['amount'],
      reason: raw['reason'],
      requestId: isNonEmptyString(raw['requestId']) ? raw['requestId'] : undefined,
    },
  };
}

export async function handlePayrollAdjust(
  input: unknown,
  deps: PayrollAdjustDeps,
): Promise<PayrollAdjustResult> {
  const validated = validatePayrollAdjustRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const requestId = req.requestId ?? randomUUID();

  try {
    const existing = await deps.repo.findByIdempotencyKey(req.tenantId, requestId);
    if (existing) {
      return { ok: true, data: existing, idempotent: true };
    }

    const now = deps.now ? deps.now() : new Date();
    const id = deps.newId ? deps.newId() : randomUUID();
    const record: PayrollAdjustRecord = {
      id,
      tenantId: req.tenantId,
      period: req.period,
      employeeId: req.employeeId,
      itemCode: req.itemCode,
      action: req.action,
      amount: req.amount,
      reason: req.reason,
      requestId,
      createdAt: now.toISOString(),
    };

    const saved = await deps.repo.insert(record);
    return { ok: true, data: saved, idempotent: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return fail('INTERNAL_ERROR', message);
  }
}

export class InMemoryPayrollAdjustRepo implements PayrollAdjustRepo {
  private readonly byKey = new Map<string, PayrollAdjustRecord>();

  private key(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async findByIdempotencyKey(tenantId: string, requestId: string): Promise<PayrollAdjustRecord | null> {
    return this.byKey.get(this.key(tenantId, requestId)) ?? null;
  }

  async insert(record: PayrollAdjustRecord): Promise<PayrollAdjustRecord> {
    const k = this.key(record.tenantId, record.requestId);
    const existing = this.byKey.get(k);
    if (existing) {
      return existing;
    }
    this.byKey.set(k, record);
    return record;
  }
}
