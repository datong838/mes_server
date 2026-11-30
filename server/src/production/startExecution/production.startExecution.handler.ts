import { randomUUID } from 'node:crypto';

export type ExecutionStatus = 'RUNNING' | 'COMPLETED' | 'CANCELLED';

export interface StartExecutionRequest {
  workOrderId: string;
  lineId: string;
  operatorId: string;
  idempotencyKey: string;
  startedAt?: string;
}

export interface StartExecutionResponse {
  executionId: string;
  workOrderId: string;
  lineId: string;
  operatorId: string;
  status: ExecutionStatus;
  startedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'WORK_ORDER_NOT_FOUND'
  | 'WORK_ORDER_NOT_STARTABLE'
  | 'LINE_NOT_FOUND'
  | 'OPERATOR_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface WorkOrderRecord {
  workOrderId: string;
  lineId: string;
  status: 'PLANNED' | 'RUNNING' | 'COMPLETED' | 'CANCELLED';
}

export interface ExecutionRecord {
  executionId: string;
  workOrderId: string;
  lineId: string;
  operatorId: string;
  status: ExecutionStatus;
  startedAt: string;
  idempotencyKey: string;
}

export interface ProductionRepo {
  findWorkOrder(workOrderId: string): Promise<WorkOrderRecord | null>;
  lineExists(lineId: string): Promise<boolean>;
  operatorExists(operatorId: string): Promise<boolean>;
  findExecutionByIdempotencyKey(key: string): Promise<ExecutionRecord | null>;
  insertExecution(record: ExecutionRecord): Promise<void>;
  markWorkOrderRunning(workOrderId: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface StartExecutionDeps {
  repo: ProductionRepo;
  clock: Clock;
  idGen: IdGenerator;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<StartExecutionRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const fields: Array<keyof StartExecutionRequest> = [
    'workOrderId',
    'lineId',
    'operatorId',
    'idempotencyKey',
  ];
  for (const f of fields) {
    const v = raw[f];
    if (!isNonEmptyString(v)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `field ${f} is required and must be a non-empty string`, details: { field: f } },
      };
    }
    if (!ID_PATTERN.test(v)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `field ${f} has invalid format`, details: { field: f } },
      };
    }
  }
  if (raw['startedAt'] !== undefined) {
    if (typeof raw['startedAt'] !== 'string' || !ISO_PATTERN.test(raw['startedAt'])) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'field startedAt must be an ISO-8601 timestamp', details: { field: 'startedAt' } },
      };
    }
  }
  const req: StartExecutionRequest = {
    workOrderId: raw['workOrderId'] as string,
    lineId: raw['lineId'] as string,
    operatorId: raw['operatorId'] as string,
    idempotencyKey: raw['idempotencyKey'] as string,
  };
  if (typeof raw['startedAt'] === 'string') {
    req.startedAt = raw['startedAt'];
  }
  return { ok: true, value: req };
}

function toResponse(rec: ExecutionRecord, replay: boolean): StartExecutionResponse {
  return {
    executionId: rec.executionId,
    workOrderId: rec.workOrderId,
    lineId: rec.lineId,
    operatorId: rec.operatorId,
    status: rec.status,
    startedAt: rec.startedAt,
    idempotentReplay: replay,
  };
}

export async function startExecutionService(
  deps: StartExecutionDeps,
  req: StartExecutionRequest,
): Promise<HandlerResult<StartExecutionResponse>> {
  const existing = await deps.repo.findExecutionByIdempotencyKey(req.idempotencyKey);
  if (existing) {
    if (existing.workOrderId !== req.workOrderId || existing.lineId !== req.lineId || existing.operatorId !== req.operatorId) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used with different request payload',
          details: { idempotencyKey: req.idempotencyKey, executionId: existing.executionId },
        },
      };
    }
    return { ok: true, value: toResponse(existing, true) };
  }

  const workOrder = await deps.repo.findWorkOrder(req.workOrderId);
  if (!workOrder) {
    return { ok: false, error: { code: 'WORK_ORDER_NOT_FOUND', message: `work order ${req.workOrderId} not found`, details: { workOrderId: req.workOrderId } } };
  }
  if (workOrder.lineId !== req.lineId) {
    return {
      ok: false,
      error: {
        code: 'WORK_ORDER_NOT_STARTABLE',
        message: 'work order does not belong to the given line',
        details: { workOrderId: req.workOrderId, lineId: req.lineId, expectedLineId: workOrder.lineId },
      },
    };
  }
  if (workOrder.status !== 'PLANNED') {
    return {
      ok: false,
      error: {
        code: 'WORK_ORDER_NOT_STARTABLE',
        message: `work order status ${workOrder.status} is not startable`,
        details: { workOrderId: req.workOrderId, status: workOrder.status },
      },
    };
  }

  const lineOk = await deps.repo.lineExists(req.lineId);
  if (!lineOk) {
    return { ok: false, error: { code: 'LINE_NOT_FOUND', message: `line ${req.lineId} not found`, details: { lineId: req.lineId } } };
  }
  const operatorOk = await deps.repo.operatorExists(req.operatorId);
  if (!operatorOk) {
    return { ok: false, error: { code: 'OPERATOR_NOT_FOUND', message: `operator ${req.operatorId} not found`, details: { operatorId: req.operatorId } } };
  }

  const startedAt = req.startedAt ?? deps.clock.now().toISOString();
  const record: ExecutionRecord = {
    executionId: deps.idGen.next(),
    workOrderId: req.workOrderId,
    lineId: req.lineId,
    operatorId: req.operatorId,
    status: 'RUNNING',
    startedAt,
    idempotencyKey: req.idempotencyKey,
  };

  await deps.repo.insertExecution(record);
  await deps.repo.markWorkOrderRunning(req.workOrderId);

  return { ok: true, value: toResponse(record, false) };
}

export async function startExecutionHandler(
  deps: StartExecutionDeps,
  input: unknown,
): Promise<HandlerResult<StartExecutionResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  return startExecutionService(deps, validated.value);
}

export function createInMemoryRepo(seed?: {
  workOrders?: WorkOrderRecord[];
  lines?: string[];
  operators?: string[];
}): ProductionRepo {
  const workOrders = new Map<string, WorkOrderRecord>();
  for (const wo of seed?.workOrders ?? []) {
    workOrders.set(wo.workOrderId, { ...wo });
  }
  const lines = new Set<string>(seed?.lines ?? []);
  const operators = new Set<string>(seed?.operators ?? []);
  const executions = new Map<string, ExecutionRecord>();

  return {
    async findWorkOrder(workOrderId: string): Promise<WorkOrderRecord | null> {
      const wo = workOrders.get(workOrderId);
      return wo ? { ...wo } : null;
    },
    async lineExists(lineId: string): Promise<boolean> {
      return lines.has(lineId);
    },
    async operatorExists(operatorId: string): Promise<boolean> {
      return operators.has(operatorId);
    },
    async findExecutionByIdempotencyKey(key: string): Promise<ExecutionRecord | null> {
      const rec = executions.get(key);
      return rec ? { ...rec } : null;
    },
    async insertExecution(record: ExecutionRecord): Promise<void> {
      if (executions.has(record.idempotencyKey)) {
        throw new Error(`duplicate idempotencyKey ${record.idempotencyKey}`);
      }
      executions.set(record.idempotencyKey, { ...record });
    },
    async markWorkOrderRunning(workOrderId: string): Promise<void> {
      const wo = workOrders.get(workOrderId);
      if (wo) {
        wo.status = 'RUNNING';
      }
    },
  };
}

export function createFixedClock(iso: string): Clock {
  return { now: () => new Date(iso) };
}

export function createSequentialIdGenerator(prefix = 'exec'): IdGenerator {
  let n = 0;
  return {
    next(): string {
      n += 1;
      return `${prefix}-${String(n).padStart(6, '0')}`;
    },
  };
}

export function createUuidIdGenerator(): IdGenerator {
  return { next: () => randomUUID() };
}
