import { randomUUID } from 'node:crypto';

export type ImprovementStatus = 'open' | 'in_progress' | 'resolved' | 'closed' | 'reopened';

export interface ImprovementRecord {
  id: string;
  tenantId: string;
  status: ImprovementStatus;
  reopenCount: number;
  version: number;
  updatedAt: string;
  lastReopenReason: string | null;
}

export interface ReopenRequest {
  tenantId: string;
  improvementId: string;
  reason: string;
  idempotencyKey: string;
  expectedVersion?: number;
}

export interface ReopenResponse {
  improvementId: string;
  status: ImprovementStatus;
  reopenCount: number;
  version: number;
  updatedAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface ServiceError {
  ok: false;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> = { ok: true; value: T } | ServiceError;

export interface ImprovementRepo {
  findById(tenantId: string, improvementId: string): Promise<ImprovementRecord | null>;
  save(record: ImprovementRecord): Promise<void>;
  findIdempotentResult(tenantId: string, idempotencyKey: string): Promise<ReopenResponse | null>;
  saveIdempotentResult(tenantId: string, idempotencyKey: string, response: ReopenResponse): Promise<void>;
}

export class InMemoryImprovementRepo implements ImprovementRepo {
  private readonly records = new Map<string, ImprovementRecord>();
  private readonly idempotent = new Map<string, ReopenResponse>();

  private recordKey(tenantId: string, improvementId: string): string {
    return `${tenantId}::${improvementId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  seed(record: ImprovementRecord): void {
    this.records.set(this.recordKey(record.tenantId, record.id), { ...record });
  }

  async findById(tenantId: string, improvementId: string): Promise<ImprovementRecord | null> {
    const found = this.records.get(this.recordKey(tenantId, improvementId));
    return found ? { ...found } : null;
  }

  async save(record: ImprovementRecord): Promise<void> {
    this.records.set(this.recordKey(record.tenantId, record.id), { ...record });
  }

  async findIdempotentResult(tenantId: string, idempotencyKey: string): Promise<ReopenResponse | null> {
    const found = this.idempotent.get(this.idemKey(tenantId, idempotencyKey));
    return found ? { ...found } : null;
  }

  async saveIdempotentResult(tenantId: string, idempotencyKey: string, response: ReopenResponse): Promise<void> {
    this.idempotent.set(this.idemKey(tenantId, idempotencyKey), { ...response });
  }
}

const REOPENABLE_STATUSES: ReadonlySet<ImprovementStatus> = new Set<ImprovementStatus>(['resolved', 'closed']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): Result<ReopenRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required', details: { field: 'tenantId' } };
  }
  if (!isNonEmptyString(raw.improvementId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'improvementId is required', details: { field: 'improvementId' } };
  }
  if (!isNonEmptyString(raw.reason)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason is required', details: { field: 'reason' } };
  }
  if (raw.reason.trim().length > 2000) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'reason exceeds 2000 characters', details: { field: 'reason' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required', details: { field: 'idempotencyKey' } };
  }
  if (raw.expectedVersion !== undefined) {
    if (typeof raw.expectedVersion !== 'number' || !Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a non-negative integer', details: { field: 'expectedVersion' } };
    }
  }
  return {
    ok: true,
    value: {
      tenantId: raw.tenantId.trim(),
      improvementId: raw.improvementId.trim(),
      reason: raw.reason.trim(),
      idempotencyKey: raw.idempotencyKey.trim(),
      expectedVersion: raw.expectedVersion as number | undefined,
    },
  };
}

export class ImprovementReopenService {
  constructor(private readonly repo: ImprovementRepo) {}

  async reopen(input: unknown): Promise<Result<ReopenResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    const replay = await this.repo.findIdempotentResult(req.tenantId, req.idempotencyKey);
    if (replay) {
      if (replay.improvementId !== req.improvementId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for a different improvement',
          details: { idempotencyKey: req.idempotencyKey },
        };
      }
      return { ok: true, value: { ...replay, idempotentReplay: true } };
    }

    const record = await this.repo.findById(req.tenantId, req.improvementId);
    if (!record) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: 'improvement not found',
        details: { improvementId: req.improvementId },
      };
    }

    if (req.expectedVersion !== undefined && req.expectedVersion !== record.version) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: 'expectedVersion does not match current version',
        details: { expectedVersion: req.expectedVersion, currentVersion: record.version },
      };
    }

    if (!REOPENABLE_STATUSES.has(record.status)) {
      return {
        ok: false,
        code: 'INVALID_STATE',
        message: `improvement in status '${record.status}' cannot be reopened`,
        details: { status: record.status },
      };
    }

    const updated: ImprovementRecord = {
      ...record,
      status: 'reopened',
      reopenCount: record.reopenCount + 1,
      version: record.version + 1,
      updatedAt: new Date().toISOString(),
      lastReopenReason: req.reason,
    };
    await this.repo.save(updated);

    const response: ReopenResponse = {
      improvementId: updated.id,
      status: updated.status,
      reopenCount: updated.reopenCount,
      version: updated.version,
      updatedAt: updated.updatedAt,
      idempotentReplay: false,
    };
    await this.repo.saveIdempotentResult(req.tenantId, req.idempotencyKey, response);
    return { ok: true, value: response };
  }
}

export interface HandlerContext {
  requestId?: string;
}

export interface HandlerResult {
  status: number;
  body: ReopenResponse | { error: { code: ErrorCode; message: string; details?: Record<string, unknown>; requestId?: string } };
}

export class ImprovementReopenHandler {
  private readonly service: ImprovementReopenService;

  constructor(repo: ImprovementRepo) {
    this.service = new ImprovementReopenService(repo);
  }

  async handle(input: unknown, ctx: HandlerContext = {}): Promise<HandlerResult> {
    const result = await this.service.reopen(input);
    if (result.ok) {
      return { status: result.value.idempotentReplay ? 200 : 201, body: result.value };
    }
    const statusByCode: Record<ErrorCode, number> = {
      INVALID_ARGUMENT: 400,
      NOT_FOUND: 404,
      INVALID_STATE: 409,
      VERSION_CONFLICT: 409,
      IDEMPOTENCY_CONFLICT: 409,
    };
    return {
      status: statusByCode[result.code],
      body: {
        error: {
          code: result.code,
          message: result.message,
          details: result.details,
          requestId: ctx.requestId ?? randomUUID(),
        },
      },
    };
  }
}
