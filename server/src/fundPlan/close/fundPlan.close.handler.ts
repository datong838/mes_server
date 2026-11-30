import { randomUUID } from 'node:crypto';

export type FundPlanStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'CLOSED' | 'CANCELLED';

export interface FundPlanRecord {
  planId: string;
  tenantId: string;
  status: FundPlanStatus;
  version: number;
  closedAt: string | null;
  closeRemark: string | null;
  updatedAt: string;
}

export interface CloseFundPlanRequest {
  planId: string;
  tenantId: string;
  operatorId: string;
  expectedVersion?: number;
  remark?: string;
  idempotencyKey?: string;
}

export interface CloseFundPlanResponse {
  planId: string;
  status: FundPlanStatus;
  version: number;
  closedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PLAN_NOT_FOUND'
  | 'INVALID_STATUS_TRANSITION'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: ServiceError };

export interface FundPlanRepo {
  findById(tenantId: string, planId: string): Promise<FundPlanRecord | null>;
  update(record: FundPlanRecord): Promise<void>;
}

export interface IdempotencyStore {
  get(tenantId: string, key: string): Promise<CloseFundPlanResponse | null>;
  put(tenantId: string, key: string, response: CloseFundPlanResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  repo: FundPlanRepo;
  idempotency: IdempotencyStore;
  clock?: Clock;
}

const CLOSABLE_STATUSES: ReadonlySet<FundPlanStatus> = new Set<FundPlanStatus>(['APPROVED']);

const systemClock: Clock = { now: () => new Date() };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): Result<CloseFundPlanRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.planId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'planId is required', details: { field: 'planId' } } };
  }
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } } };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } } };
  }
  if (raw.expectedVersion !== undefined) {
    if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 0) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer', details: { field: 'expectedVersion' } },
      };
    }
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string', details: { field: 'remark' } } };
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string', details: { field: 'idempotencyKey' } } };
  }
  return {
    ok: true,
    value: {
      planId: raw.planId.trim(),
      tenantId: raw.tenantId.trim(),
      operatorId: raw.operatorId.trim(),
      expectedVersion: raw.expectedVersion as number | undefined,
      remark: typeof raw.remark === 'string' ? raw.remark : undefined,
      idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey.trim() : undefined,
    },
  };
}

export class FundPlanCloseService {
  private readonly repo: FundPlanRepo;
  private readonly idempotency: IdempotencyStore;
  private readonly clock: Clock;

  constructor(deps: HandlerDeps) {
    this.repo = deps.repo;
    this.idempotency = deps.idempotency;
    this.clock = deps.clock ?? systemClock;
  }

  async close(req: CloseFundPlanRequest): Promise<Result<CloseFundPlanResponse>> {
    if (req.idempotencyKey) {
      const cached = await this.idempotency.get(req.tenantId, req.idempotencyKey);
      if (cached) {
        if (cached.planId !== req.planId) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey already used for a different plan',
              details: { idempotencyKey: req.idempotencyKey, existingPlanId: cached.planId },
            },
          };
        }
        return { ok: true, value: { ...cached, idempotentReplay: true } };
      }
    }

    const record = await this.repo.findById(req.tenantId, req.planId);
    if (!record) {
      return { ok: false, error: { code: 'PLAN_NOT_FOUND', message: 'fund plan not found', details: { planId: req.planId } } };
    }

    if (req.expectedVersion !== undefined && record.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'fund plan version mismatch',
          details: { expected: req.expectedVersion, actual: record.version },
        },
      };
    }

    if (record.status === 'CLOSED') {
      const replay: CloseFundPlanResponse = {
        planId: record.planId,
        status: record.status,
        version: record.version,
        closedAt: record.closedAt ?? this.clock.now().toISOString(),
        idempotentReplay: true,
      };
      if (req.idempotencyKey) {
        await this.idempotency.put(req.tenantId, req.idempotencyKey, replay);
      }
      return { ok: true, value: replay };
    }

    if (!CLOSABLE_STATUSES.has(record.status)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_STATUS_TRANSITION',
          message: `cannot close fund plan in status ${record.status}`,
          details: { status: record.status },
        },
      };
    }

    const nowIso = this.clock.now().toISOString();
    const updated: FundPlanRecord = {
      ...record,
      status: 'CLOSED',
      version: record.version + 1,
      closedAt: nowIso,
      closeRemark: req.remark ?? null,
      updatedAt: nowIso,
    };
    await this.repo.update(updated);

    const response: CloseFundPlanResponse = {
      planId: updated.planId,
      status: updated.status,
      version: updated.version,
      closedAt: nowIso,
      idempotentReplay: false,
    };
    if (req.idempotencyKey) {
      await this.idempotency.put(req.tenantId, req.idempotencyKey, response);
    }
    return { ok: true, value: response };
  }
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export function createFundPlanCloseHandler(deps: HandlerDeps) {
  const service = new FundPlanCloseService(deps);
  return async function handle(input: unknown): Promise<HandlerResult> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return { status: 400, body: { ok: false, error: validated.error } };
    }
    try {
      const result = await service.close(validated.value);
      if (result.ok) {
        return { status: 200, body: { ok: true, data: result.value } };
      }
      const statusMap: Record<ErrorCode, number> = {
        INVALID_ARGUMENT: 400,
        PLAN_NOT_FOUND: 404,
        INVALID_STATUS_TRANSITION: 409,
        VERSION_CONFLICT: 409,
        IDEMPOTENCY_CONFLICT: 409,
        INTERNAL_ERROR: 500,
      };
      return { status: statusMap[result.error.code], body: { ok: false, error: result.error } };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return {
        status: 500,
        body: { ok: false, error: { code: 'INTERNAL_ERROR', message, traceId: randomUUID() } },
      };
    }
  };
}
