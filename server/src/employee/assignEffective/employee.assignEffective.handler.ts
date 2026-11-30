import { randomUUID } from 'node:crypto';

export type EmployeeAssignEffectiveRequest = {
  employeeId: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  reason?: string | null;
  idempotencyKey?: string | null;
};

export type EmployeeAssignEffectiveResponse = {
  assignmentId: string;
  employeeId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  status: 'ACTIVE';
  createdAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'EMPLOYEE_NOT_FOUND'
  | 'EFFECTIVE_RANGE_INVALID'
  | 'IDEMPOTENCY_CONFLICT';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export interface EmployeeRepo {
  exists(employeeId: string): Promise<boolean>;
}

export interface AssignmentRepo {
  findByIdempotencyKey(key: string): Promise<EmployeeAssignEffectiveResponse | null>;
  insert(record: EmployeeAssignEffectiveResponse, idempotencyKey: string | null): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface Deps {
  employeeRepo: EmployeeRepo;
  assignmentRepo: AssignmentRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateRequest(
  input: unknown,
): HandlerResult<EmployeeAssignEffectiveRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.employeeId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'employeeId is required' };
  }
  if (!isNonEmptyString(raw.effectiveFrom) || !isValidIsoDate(raw.effectiveFrom)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'effectiveFrom must be a valid ISO date (YYYY-MM-DD)',
    };
  }

  let effectiveTo: string | null = null;
  if (raw.effectiveTo !== undefined && raw.effectiveTo !== null) {
    if (!isNonEmptyString(raw.effectiveTo) || !isValidIsoDate(raw.effectiveTo)) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: 'effectiveTo must be a valid ISO date (YYYY-MM-DD) when provided',
      };
    }
    effectiveTo = raw.effectiveTo;
  }

  if (effectiveTo !== null && effectiveTo < raw.effectiveFrom) {
    return {
      ok: false,
      code: 'EFFECTIVE_RANGE_INVALID',
      message: 'effectiveTo must not be earlier than effectiveFrom',
    };
  }

  let reason: string | null = null;
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason must be a string' };
    }
    reason = raw.reason;
  }

  let idempotencyKey: string | null = null;
  if (raw.idempotencyKey !== undefined && raw.idempotencyKey !== null) {
    if (!isNonEmptyString(raw.idempotencyKey)) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: 'idempotencyKey must be a non-empty string when provided',
      };
    }
    idempotencyKey = raw.idempotencyKey;
  }

  return {
    ok: true,
    value: {
      employeeId: raw.employeeId,
      effectiveFrom: raw.effectiveFrom,
      effectiveTo,
      reason,
      idempotencyKey,
    },
  };
}

export async function assignEffective(
  deps: Deps,
  input: unknown,
): Promise<HandlerResult<EmployeeAssignEffectiveResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) return validated;
  const req = validated.value;

  if (req.idempotencyKey != null) {
    const existing = await deps.assignmentRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existing !== null) {
      if (existing.employeeId !== req.employeeId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different employee',
        };
      }
      return { ok: true, value: existing };
    }
  }

  const employeeExists = await deps.employeeRepo.exists(req.employeeId);
  if (!employeeExists) {
    return { ok: false, code: 'EMPLOYEE_NOT_FOUND', message: 'employee not found' };
  }

  const record: EmployeeAssignEffectiveResponse = {
    assignmentId: deps.idGenerator.next(),
    employeeId: req.employeeId,
    effectiveFrom: req.effectiveFrom,
    effectiveTo: req.effectiveTo ?? null,
    status: 'ACTIVE',
    createdAt: deps.clock.now().toISOString(),
  };

  await deps.assignmentRepo.insert(record, req.idempotencyKey ?? null);
  return { ok: true, value: record };
}

export function createDefaultDeps(): Deps {
  const employees = new Set<string>();
  const byKey = new Map<string, EmployeeAssignEffectiveResponse>();
  return {
    employeeRepo: {
      async exists(employeeId: string): Promise<boolean> {
        return employees.has(employeeId);
      },
    },
    assignmentRepo: {
      async findByIdempotencyKey(key: string): Promise<EmployeeAssignEffectiveResponse | null> {
        return byKey.get(key) ?? null;
      },
      async insert(record: EmployeeAssignEffectiveResponse, idempotencyKey: string | null): Promise<void> {
        if (idempotencyKey !== null) byKey.set(idempotencyKey, record);
      },
    },
    clock: { now: () => new Date() },
    idGenerator: { next: () => randomUUID() },
  };
}
