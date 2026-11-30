import { randomUUID } from 'node:crypto';

export type MaintenanceCompletionStatus = 'submitted' | 'rejected' | 'approved';

export interface MaintenanceCompletionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workOrderId: string;
  readonly status: MaintenanceCompletionStatus;
  readonly rejectReason: string | null;
  readonly rejectedBy: string | null;
  readonly rejectedAt: string | null;
  readonly version: number;
  readonly updatedAt: string;
}

export interface RejectCompletionRequest {
  readonly tenantId: string;
  readonly workOrderId: string;
  readonly completionId: string;
  readonly operatorId: string;
  readonly reason: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface RejectCompletionResponse {
  readonly completionId: string;
  readonly workOrderId: string;
  readonly status: MaintenanceCompletionStatus;
  readonly rejectReason: string;
  readonly rejectedBy: string;
  readonly rejectedAt: string;
  readonly version: number;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT_STATE'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly message: string;
}

export interface ServiceSuccess {
  readonly ok: true;
  readonly data: RejectCompletionResponse;
}

export type ServiceResult = ServiceSuccess | ServiceError;

export interface CompletionRepo {
  findById(tenantId: string, completionId: string): Promise<MaintenanceCompletionRecord | null>;
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<RejectCompletionResponse | null>;
  saveRejection(
    record: MaintenanceCompletionRecord,
    patch: {
      readonly reason: string;
      readonly operatorId: string;
      readonly rejectedAt: string;
      readonly expectedVersion: number;
      readonly idempotencyKey: string;
    },
  ): Promise<RejectCompletionResponse>;
}

export class InMemoryCompletionRepo implements CompletionRepo {
  private readonly records = new Map<string, MaintenanceCompletionRecord>();
  private readonly idempotency = new Map<string, RejectCompletionResponse>();

  constructor(seed: readonly MaintenanceCompletionRecord[] = []) {
    for (const record of seed) {
      this.records.set(this.recordKey(record.tenantId, record.id), record);
    }
  }

  private recordKey(tenantId: string, id: string): string {
    return `${tenantId}::${id}`;
  }

  private idemKey(tenantId: string, key: string): string {
    return `${tenantId}::${key}`;
  }

  async findById(tenantId: string, completionId: string): Promise<MaintenanceCompletionRecord | null> {
    return this.records.get(this.recordKey(tenantId, completionId)) ?? null;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<RejectCompletionResponse | null> {
    return this.idempotency.get(this.idemKey(tenantId, idempotencyKey)) ?? null;
  }

  async saveRejection(
    record: MaintenanceCompletionRecord,
    patch: {
      readonly reason: string;
      readonly operatorId: string;
      readonly rejectedAt: string;
      readonly expectedVersion: number;
      readonly idempotencyKey: string;
    },
  ): Promise<RejectCompletionResponse> {
    const current = this.records.get(this.recordKey(record.tenantId, record.id));
    if (!current) {
      throw new Error('RECORD_DISAPPEARED');
    }
    if (current.version !== patch.expectedVersion) {
      throw new Error('VERSION_CONFLICT');
    }
    const next: MaintenanceCompletionRecord = {
      ...current,
      status: 'rejected',
      rejectReason: patch.reason,
      rejectedBy: patch.operatorId,
      rejectedAt: patch.rejectedAt,
      version: current.version + 1,
      updatedAt: patch.rejectedAt,
    };
    this.records.set(this.recordKey(next.tenantId, next.id), next);
    const response: RejectCompletionResponse = {
      completionId: next.id,
      workOrderId: next.workOrderId,
      status: next.status,
      rejectReason: patch.reason,
      rejectedBy: patch.operatorId,
      rejectedAt: patch.rejectedAt,
      version: next.version,
      idempotentReplay: false,
    };
    this.idempotency.set(this.idemKey(next.tenantId, patch.idempotencyKey), response);
    return response;
  }
}

const MAX_REASON_LENGTH = 500;
const MIN_REASON_LENGTH = 2;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function validateRequest(input: unknown): { ok: true; value: RejectCompletionRequest } | ServiceError {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.workOrderId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'workOrderId is required' };
  }
  if (!isNonEmptyString(raw.completionId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'completionId is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isNonEmptyString(raw.reason)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason is required' };
  }
  const reason = raw.reason.trim();
  if (reason.length < MIN_REASON_LENGTH || reason.length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: `reason length must be between ${MIN_REASON_LENGTH} and ${MAX_REASON_LENGTH}`,
    };
  }
  if (!isPositiveInteger(raw.expectedVersion)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  return {
    ok: true,
    value: {
      tenantId: raw.tenantId,
      workOrderId: raw.workOrderId,
      completionId: raw.completionId,
      operatorId: raw.operatorId,
      reason,
      expectedVersion: raw.expectedVersion,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

export class RejectCompletionService {
  constructor(private readonly repo: CompletionRepo) {}

  async execute(req: RejectCompletionRequest): Promise<ServiceResult> {
    const replay = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.completionId !== req.completionId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different completion',
        };
      }
      return { ok: true, data: { ...replay, idempotentReplay: true } };
    }

    const record = await this.repo.findById(req.tenantId, req.completionId);
    if (!record) {
      return { ok: false, code: 'NOT_FOUND', message: 'completion record not found' };
    }
    if (record.workOrderId !== req.workOrderId) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'workOrderId does not match completion record' };
    }
    if (record.status !== 'submitted') {
      return {
        ok: false,
        code: 'CONFLICT_STATE',
        message: `completion cannot be rejected from status ${record.status}`,
      };
    }
    if (record.version !== req.expectedVersion) {
      return { ok: false, code: 'VERSION_CONFLICT', message: 'expectedVersion does not match current version' };
    }

    try {
      const data = await this.repo.saveRejection(record, {
        reason: req.reason,
        operatorId: req.operatorId,
        rejectedAt: new Date().toISOString(),
        expectedVersion: req.expectedVersion,
        idempotencyKey: req.idempotencyKey,
      });
      return { ok: true, data };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      if (message === 'VERSION_CONFLICT') {
        return { ok: false, code: 'VERSION_CONFLICT', message: 'concurrent modification detected' };
      }
      return { ok: false, code: 'CONFLICT_STATE', message };
    }
  }
}

export interface HandlerContext {
  readonly traceId?: string;
}

export interface HandlerResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export class RejectCompletionHandler {
  private readonly service: RejectCompletionService;

  constructor(repo: CompletionRepo) {
    this.service = new RejectCompletionService(repo);
  }

  async handle(input: unknown, ctx: HandlerContext = {}): Promise<HandlerResult> {
    const traceId = ctx.traceId ?? randomUUID();
    const validated = validateRequest(input);
    if (!('ok' in validated) || validated.ok !== true) {
      const err = validated as ServiceError;
      return {
        status: 400,
        body: { ok: false, code: err.code, message: err.message, traceId },
      };
    }
    const result = await this.service.execute(validated.value);
    if (result.ok) {
      return { status: 200, body: { ok: true, data: result.data, traceId } };
    }
    const statusByCode: Record<ErrorCode, number> = {
      INVALID_ARGUMENT: 400,
      NOT_FOUND: 404,
      CONFLICT_STATE: 409,
      VERSION_CONFLICT: 409,
      IDEMPOTENCY_CONFLICT: 409,
    };
    return {
      status: statusByCode[result.code],
      body: { ok: false, code: result.code, message: result.message, traceId },
    };
  }
}

export function createRejectCompletionHandler(repo: CompletionRepo): RejectCompletionHandler {
  return new RejectCompletionHandler(repo);
}
