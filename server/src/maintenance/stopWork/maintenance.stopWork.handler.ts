import { randomUUID } from 'node:crypto';

export type StopWorkStatus = 'STOPPED';

export interface StopWorkRequest {
  workOrderId: string;
  reason: string;
  operatorId: string;
  idempotencyKey?: string;
}

export interface StopWorkResponse {
  workOrderId: string;
  status: StopWorkStatus;
  stoppedAt: string;
  reason: string;
  operatorId: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'WORK_ORDER_NOT_FOUND'
  | 'WORK_ORDER_ALREADY_STOPPED'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface WorkOrderRecord {
  workOrderId: string;
  status: 'IN_PROGRESS' | 'STOPPED' | 'COMPLETED';
  stoppedAt: string | null;
  stopReason: string | null;
  stopOperatorId: string | null;
}

export interface WorkOrderRepo {
  findById(workOrderId: string): Promise<WorkOrderRecord | null>;
  markStopped(
    workOrderId: string,
    patch: { stoppedAt: string; stopReason: string; stopOperatorId: string },
  ): Promise<WorkOrderRecord>;
}

export interface IdempotencyRepo {
  get(key: string): Promise<StopWorkResponse | null>;
  put(key: string, response: StopWorkResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface StopWorkDeps {
  workOrderRepo: WorkOrderRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const WORK_ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{3,64}$/;
const OPERATOR_ID_PATTERN = /^[A-Za-z0-9_-]{2,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const REASON_MIN = 2;
const REASON_MAX = 500;

function invalid(message: string, details?: Record<string, unknown>): Result<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateStopWorkRequest(input: unknown): Result<StopWorkRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return invalid('request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  const workOrderId = raw['workOrderId'];
  if (typeof workOrderId !== 'string' || !WORK_ORDER_ID_PATTERN.test(workOrderId)) {
    return invalid('workOrderId must match /^[A-Za-z0-9_-]{3,64}$/', { field: 'workOrderId' });
  }

  const reason = raw['reason'];
  if (typeof reason !== 'string') {
    return invalid('reason must be a string', { field: 'reason' });
  }
  const trimmedReason = reason.trim();
  if (trimmedReason.length < REASON_MIN || trimmedReason.length > REASON_MAX) {
    return invalid(`reason length must be between ${REASON_MIN} and ${REASON_MAX}`, {
      field: 'reason',
    });
  }

  const operatorId = raw['operatorId'];
  if (typeof operatorId !== 'string' || !OPERATOR_ID_PATTERN.test(operatorId)) {
    return invalid('operatorId must match /^[A-Za-z0-9_-]{2,64}$/', { field: 'operatorId' });
  }

  const rawKey = raw['idempotencyKey'];
  let idempotencyKey: string | undefined;
  if (rawKey !== undefined && rawKey !== null) {
    if (typeof rawKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(rawKey)) {
      return invalid('idempotencyKey must match /^[A-Za-z0-9:_-]{8,128}$/', {
        field: 'idempotencyKey',
      });
    }
    idempotencyKey = rawKey;
  }

  const request: StopWorkRequest = { workOrderId, reason: trimmedReason, operatorId };
  if (idempotencyKey !== undefined) {
    request.idempotencyKey = idempotencyKey;
  }
  return { ok: true, value: request };
}

export class StopWorkService {
  constructor(private readonly deps: StopWorkDeps) {}

  async stopWork(input: unknown): Promise<Result<StopWorkResponse>> {
    const validated = validateStopWorkRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    if (req.idempotencyKey !== undefined) {
      const cached = await this.deps.idempotencyRepo.get(req.idempotencyKey);
      if (cached !== null) {
        if (cached.workOrderId !== req.workOrderId) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey already used for a different work order',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, value: { ...cached, idempotentReplay: true } };
      }
    }

    const record = await this.deps.workOrderRepo.findById(req.workOrderId);
    if (record === null) {
      return {
        ok: false,
        error: {
          code: 'WORK_ORDER_NOT_FOUND',
          message: `work order ${req.workOrderId} not found`,
          details: { workOrderId: req.workOrderId },
        },
      };
    }

    if (record.status === 'STOPPED') {
      const replay: StopWorkResponse = {
        workOrderId: record.workOrderId,
        status: 'STOPPED',
        stoppedAt: record.stoppedAt ?? this.deps.clock.now().toISOString(),
        reason: record.stopReason ?? req.reason,
        operatorId: record.stopOperatorId ?? req.operatorId,
        idempotentReplay: true,
      };
      if (req.idempotencyKey !== undefined) {
        await this.deps.idempotencyRepo.put(req.idempotencyKey, replay);
      }
      return { ok: true, value: replay };
    }

    if (record.status === 'COMPLETED') {
      return {
        ok: false,
        error: {
          code: 'WORK_ORDER_ALREADY_STOPPED',
          message: `work order ${req.workOrderId} is completed and cannot be stopped`,
          details: { workOrderId: req.workOrderId, status: record.status },
        },
      };
    }

    const stoppedAt = this.deps.clock.now().toISOString();
    const updated = await this.deps.workOrderRepo.markStopped(req.workOrderId, {
      stoppedAt,
      stopReason: req.reason,
      stopOperatorId: req.operatorId,
    });

    const response: StopWorkResponse = {
      workOrderId: updated.workOrderId,
      status: 'STOPPED',
      stoppedAt: updated.stoppedAt ?? stoppedAt,
      reason: updated.stopReason ?? req.reason,
      operatorId: updated.stopOperatorId ?? req.operatorId,
      idempotentReplay: false,
    };

    if (req.idempotencyKey !== undefined) {
      await this.deps.idempotencyRepo.put(req.idempotencyKey, response);
    }
    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  requestId?: string;
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export class StopWorkHandler {
  constructor(private readonly service: StopWorkService) {}

  async handle(payload: unknown, ctx: HandlerContext = {}): Promise<HandlerResult> {
    const requestId = ctx.requestId ?? randomUUID();
    const result = await this.service.stopWork(payload);
    if (result.ok) {
      return {
        status: 200,
        body: { requestId, data: result.value },
      };
    }
    const statusByCode: Record<ErrorCode, number> = {
      INVALID_ARGUMENT: 400,
      WORK_ORDER_NOT_FOUND: 404,
      WORK_ORDER_ALREADY_STOPPED: 409,
      IDEMPOTENCY_CONFLICT: 409,
    };
    return {
      status: statusByCode[result.error.code],
      body: {
        requestId,
        error: {
          code: result.error.code,
          message: result.error.message,
          ...(result.error.details !== undefined ? { details: result.error.details } : {}),
        },
      },
    };
  }
}

export function createInMemoryDeps(seed: WorkOrderRecord[] = []): StopWorkDeps {
  const orders = new Map<string, WorkOrderRecord>();
  for (const record of seed) {
    orders.set(record.workOrderId, { ...record });
  }
  const idempotency = new Map<string, StopWorkResponse>();
  return {
    workOrderRepo: {
      async findById(workOrderId: string): Promise<WorkOrderRecord | null> {
        const found = orders.get(workOrderId);
        return found === undefined ? null : { ...found };
      },
      async markStopped(workOrderId, patch): Promise<WorkOrderRecord> {
        const current = orders.get(workOrderId);
        if (current === undefined) {
          throw new Error(`work order ${workOrderId} disappeared during update`);
        }
        const next: WorkOrderRecord = {
          ...current,
          status: 'STOPPED',
          stoppedAt: patch.stoppedAt,
          stopReason: patch.stopReason,
          stopOperatorId: patch.stopOperatorId,
        };
        orders.set(workOrderId, next);
        return { ...next };
      },
    },
    idempotencyRepo: {
      async get(key: string): Promise<StopWorkResponse | null> {
        const found = idempotency.get(key);
        return found === undefined ? null : { ...found };
      },
      async put(key: string, response: StopWorkResponse): Promise<void> {
        idempotency.set(key, { ...response });
      },
    },
    clock: {
      now(): Date {
        return new Date();
      },
    },
  };
}
