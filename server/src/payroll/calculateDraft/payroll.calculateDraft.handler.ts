import { randomUUID } from 'node:crypto';

export type PayrollPeriod = string;

export interface CalculateDraftItem {
  employeeId: string;
  baseSalary: number;
  allowance?: number;
  deduction?: number;
  overtimeHours?: number;
  overtimeRate?: number;
}

export interface CalculateDraftRequest {
  period: PayrollPeriod;
  currency?: string;
  items: CalculateDraftItem[];
  requestId?: string;
}

export interface CalculateDraftLine {
  employeeId: string;
  gross: number;
  deduction: number;
  net: number;
}

export interface CalculateDraftResult {
  draftId: string;
  period: PayrollPeriod;
  currency: string;
  lines: CalculateDraftLine[];
  totalGross: number;
  totalNet: number;
  createdAt: string;
}

export type PayrollErrorCode =
  | 'INVALID_ARGUMENT'
  | 'EMPTY_ITEMS'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export interface PayrollError {
  code: PayrollErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: PayrollError };

export interface PayrollDraftRepo {
  findDraftByRequestId(requestId: string): Promise<CalculateDraftResult | null>;
  saveDraft(requestId: string, result: CalculateDraftResult): Promise<void>;
}

export interface HandlerDeps {
  repo: PayrollDraftRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isPayrollError<T>(v: T | PayrollError): v is PayrollError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function validateItem(raw: unknown, index: number): CalculateDraftItem | PayrollError {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}] must be an object` };
  }
  const item = raw as Record<string, unknown>;
  if (!isNonEmptyString(item.employeeId)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].employeeId is required` };
  }
  if (!isFiniteNumber(item.baseSalary) || item.baseSalary < 0) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].baseSalary must be a non-negative number` };
  }
  const allowance = item.allowance;
  if (allowance !== undefined && (!isFiniteNumber(allowance) || allowance < 0)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].allowance must be a non-negative number` };
  }
  const deduction = item.deduction;
  if (deduction !== undefined && (!isFiniteNumber(deduction) || deduction < 0)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].deduction must be a non-negative number` };
  }
  const overtimeHours = item.overtimeHours;
  if (overtimeHours !== undefined && (!isFiniteNumber(overtimeHours) || overtimeHours < 0)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].overtimeHours must be a non-negative number` };
  }
  const overtimeRate = item.overtimeRate;
  if (overtimeRate !== undefined && (!isFiniteNumber(overtimeRate) || overtimeRate < 0)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].overtimeRate must be a non-negative number` };
  }
  const result: CalculateDraftItem = {
    employeeId: item.employeeId,
    baseSalary: item.baseSalary,
  };
  if (allowance !== undefined) result.allowance = allowance;
  if (deduction !== undefined) result.deduction = deduction;
  if (overtimeHours !== undefined) result.overtimeHours = overtimeHours;
  if (overtimeRate !== undefined) result.overtimeRate = overtimeRate;
  return result;
}

function validate(raw: unknown): CalculateDraftRequest | PayrollError {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = raw as Record<string, unknown>;
  if (!isNonEmptyString(body.period)) {
    return { code: 'INVALID_ARGUMENT', message: 'period is required' };
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(body.period)) {
    return { code: 'INVALID_ARGUMENT', message: 'period must be in YYYY-MM format' };
  }
  const currency = body.currency;
  if (currency !== undefined && !isNonEmptyString(currency)) {
    return { code: 'INVALID_ARGUMENT', message: 'currency must be a non-empty string' };
  }
  if (!Array.isArray(body.items)) {
    return { code: 'INVALID_ARGUMENT', message: 'items must be an array' };
  }
  if (body.items.length === 0) {
    return { code: 'EMPTY_ITEMS', message: 'items must not be empty' };
  }
  const items: CalculateDraftItem[] = [];
  for (let i = 0; i < body.items.length; i += 1) {
    const parsed = validateItem(body.items[i], i);
    if (isPayrollError(parsed)) {
      return parsed;
    }
    items.push(parsed);
  }
  const requestId = body.requestId;
  if (requestId !== undefined && !isNonEmptyString(requestId)) {
    return { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string' };
  }
  const request: CalculateDraftRequest = {
    period: body.period,
    items,
  };
  if (currency !== undefined) request.currency = currency;
  if (requestId !== undefined) request.requestId = requestId;
  return request;
}

function computeLine(item: CalculateDraftItem): CalculateDraftLine {
  const allowance = item.allowance ?? 0;
  const overtimeHours = item.overtimeHours ?? 0;
  const overtimeRate = item.overtimeRate ?? 0;
  const deduction = item.deduction ?? 0;
  const gross = round2(item.baseSalary + allowance + overtimeHours * overtimeRate);
  const net = round2(gross - deduction);
  return {
    employeeId: item.employeeId,
    gross,
    deduction: round2(deduction),
    net,
  };
}

export function createCalculateDraftHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function calculateDraft(raw: unknown): Promise<HandlerResult<CalculateDraftResult>> {
    const validated = validate(raw);
    if (isPayrollError(validated)) {
      return { ok: false, error: validated };
    }
    const request = validated;

    const requestId = request.requestId ?? newId();

    try {
      const existing = await deps.repo.findDraftByRequestId(requestId);
      if (existing !== null) {
        return { ok: true, data: existing };
      }

      const lines = request.items.map(computeLine);
      const totalGross = round2(lines.reduce((sum, l) => sum + l.gross, 0));
      const totalNet = round2(lines.reduce((sum, l) => sum + l.net, 0));

      const result: CalculateDraftResult = {
        draftId: newId(),
        period: request.period,
        currency: request.currency ?? 'CNY',
        lines,
        totalGross,
        totalNet,
        createdAt: now().toISOString(),
      };

      await deps.repo.saveDraft(requestId, result);
      return { ok: true, data: result };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export type CalculateDraftHandler = ReturnType<typeof createCalculateDraftHandler>;
