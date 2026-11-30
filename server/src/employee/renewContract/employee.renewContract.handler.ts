import { randomUUID } from 'node:crypto';

export type EmployeeStatus = 'active' | 'terminated' | 'on_leave';

export interface EmployeeRecord {
  employeeId: string;
  tenantId: string;
  status: EmployeeStatus;
  contractId: string;
  contractEndDate: string;
  contractVersion: number;
}

export interface RenewContractRequest {
  tenantId: string;
  employeeId: string;
  contractId: string;
  newEndDate: string;
  idempotencyKey: string;
  operatorId: string;
}

export interface RenewContractResponse {
  employeeId: string;
  contractId: string;
  previousEndDate: string;
  newEndDate: string;
  contractVersion: number;
  renewedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'EMPLOYEE_NOT_FOUND'
  | 'CONTRACT_NOT_FOUND'
  | 'EMPLOYEE_NOT_ACTIVE'
  | 'INVALID_DATE_RANGE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface EmployeeRepo {
  findById(tenantId: string, employeeId: string): Promise<EmployeeRecord | null>;
  updateContract(
    tenantId: string,
    employeeId: string,
    contractId: string,
    expectedVersion: number,
    newEndDate: string,
  ): Promise<EmployeeRecord | null>;
}

export interface IdempotencyRepo {
  get(tenantId: string, key: string): Promise<RenewContractResponse | null>;
  put(tenantId: string, key: string, value: RenewContractResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  employeeRepo: EmployeeRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

function validateRequest(input: unknown): HandlerResult<RenewContractRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const required: Array<keyof RenewContractRequest> = [
    'tenantId',
    'employeeId',
    'contractId',
    'newEndDate',
    'idempotencyKey',
    'operatorId',
  ];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `field "${field}" is required and must be a non-empty string`,
          details: { field },
        },
      };
    }
  }
  const newEndDate = raw['newEndDate'] as string;
  if (!isValidIsoDate(newEndDate)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'field "newEndDate" must be a valid ISO date (YYYY-MM-DD)',
        details: { field: 'newEndDate' },
      },
    };
  }
  return {
    ok: true,
    data: {
      tenantId: raw['tenantId'] as string,
      employeeId: raw['employeeId'] as string,
      contractId: raw['contractId'] as string,
      newEndDate,
      idempotencyKey: raw['idempotencyKey'] as string,
      operatorId: raw['operatorId'] as string,
    },
  };
}

export async function renewContract(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<RenewContractResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  const cached = await deps.idempotencyRepo.get(req.tenantId, req.idempotencyKey);
  if (cached) {
    if (cached.employeeId !== req.employeeId || cached.contractId !== req.contractId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotency key already used for a different employee/contract',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return { ok: true, data: cached };
  }

  const employee = await deps.employeeRepo.findById(req.tenantId, req.employeeId);
  if (!employee) {
    return {
      ok: false,
      error: {
        code: 'EMPLOYEE_NOT_FOUND',
        message: `employee ${req.employeeId} not found`,
        details: { employeeId: req.employeeId },
      },
    };
  }
  if (employee.contractId !== req.contractId) {
    return {
      ok: false,
      error: {
        code: 'CONTRACT_NOT_FOUND',
        message: `contract ${req.contractId} not found for employee ${req.employeeId}`,
        details: { contractId: req.contractId },
      },
    };
  }
  if (employee.status !== 'active') {
    return {
      ok: false,
      error: {
        code: 'EMPLOYEE_NOT_ACTIVE',
        message: `employee ${req.employeeId} is not active (status=${employee.status})`,
        details: { status: employee.status },
      },
    };
  }
  if (req.newEndDate <= employee.contractEndDate) {
    return {
      ok: false,
      error: {
        code: 'INVALID_DATE_RANGE',
        message: 'newEndDate must be later than the current contract end date',
        details: { currentEndDate: employee.contractEndDate, newEndDate: req.newEndDate },
      },
    };
  }

  const updated = await deps.employeeRepo.updateContract(
    req.tenantId,
    req.employeeId,
    req.contractId,
    employee.contractVersion,
    req.newEndDate,
  );
  if (!updated) {
    return {
      ok: false,
      error: {
        code: 'CONTRACT_NOT_FOUND',
        message: 'contract update failed due to concurrent modification',
        details: { contractId: req.contractId },
      },
    };
  }

  const response: RenewContractResponse = {
    employeeId: updated.employeeId,
    contractId: updated.contractId,
    previousEndDate: employee.contractEndDate,
    newEndDate: updated.contractEndDate,
    contractVersion: updated.contractVersion,
    renewedAt: deps.clock.now().toISOString(),
  };

  await deps.idempotencyRepo.put(req.tenantId, req.idempotencyKey, response);
  return { ok: true, data: response };
}

export interface InMemoryStoreOptions {
  employees?: EmployeeRecord[];
}

export interface InMemoryStore {
  employeeRepo: EmployeeRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

export function createInMemoryStore(options: InMemoryStoreOptions = {}): InMemoryStore {
  const employees = new Map<string, EmployeeRecord>();
  for (const record of options.employees ?? []) {
    employees.set(`${record.tenantId}:${record.employeeId}`, { ...record });
  }
  const idempotency = new Map<string, RenewContractResponse>();

  const employeeRepo: EmployeeRepo = {
    async findById(tenantId, employeeId) {
      const found = employees.get(`${tenantId}:${employeeId}`);
      return found ? { ...found } : null;
    },
    async updateContract(tenantId, employeeId, contractId, expectedVersion, newEndDate) {
      const key = `${tenantId}:${employeeId}`;
      const current = employees.get(key);
      if (!current || current.contractId !== contractId) {
        return null;
      }
      if (current.contractVersion !== expectedVersion) {
        return null;
      }
      const next: EmployeeRecord = {
        ...current,
        contractEndDate: newEndDate,
        contractVersion: current.contractVersion + 1,
      };
      employees.set(key, next);
      return { ...next };
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(tenantId, key) {
      const found = idempotency.get(`${tenantId}:${key}`);
      return found ? { ...found } : null;
    },
    async put(tenantId, key, value) {
      idempotency.set(`${tenantId}:${key}`, { ...value });
    },
  };

  const clock: Clock = {
    now() {
      return new Date();
    },
  };

  return { employeeRepo, idempotencyRepo, clock };
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
