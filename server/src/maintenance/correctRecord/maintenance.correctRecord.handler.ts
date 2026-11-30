import { createHash } from 'node:crypto';

export type MaintenanceRecordStatus = 'OPEN' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED';

export interface MaintenanceRecord {
  id: string;
  tenantId: string;
  equipmentId: string;
  status: MaintenanceRecordStatus;
  description: string;
  correctedAt: string | null;
  version: number;
  updatedAt: string;
}

export interface CorrectRecordRequest {
  tenantId: string;
  recordId: string;
  expectedVersion: number;
  idempotencyKey: string;
  description: string;
  status?: MaintenanceRecordStatus;
}

export interface CorrectRecordResponse {
  record: MaintenanceRecord;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface CorrectRecordRepo {
  findById(tenantId: string, recordId: string): Promise<MaintenanceRecord | null>;
  update(record: MaintenanceRecord): Promise<MaintenanceRecord>;
  findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<{ fingerprint: string; response: CorrectRecordResponse } | null>;
  saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    fingerprint: string,
    response: CorrectRecordResponse,
  ): Promise<void>;
}

const VALID_STATUSES: ReadonlySet<string> = new Set([
  'OPEN',
  'IN_PROGRESS',
  'DONE',
  'CANCELLED',
]);

const MAX_DESCRIPTION_LENGTH = 2000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fingerprintOf(req: CorrectRecordRequest): string {
  const canonical = JSON.stringify({
    tenantId: req.tenantId,
    recordId: req.recordId,
    expectedVersion: req.expectedVersion,
    description: req.description,
    status: req.status ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function validateCorrectRecordRequest(
  raw: unknown,
): HandlerResult<CorrectRecordRequest> {
  if (typeof raw !== 'object' || raw === null) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const input = raw as Record<string, unknown>;

  if (!isNonEmptyString(input.tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'tenantId is required' },
    };
  }
  if (!isNonEmptyString(input.recordId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'recordId is required' },
    };
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }
  if (
    typeof input.expectedVersion !== 'number' ||
    !Number.isInteger(input.expectedVersion) ||
    input.expectedVersion < 0
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'expectedVersion must be a non-negative integer',
      },
    };
  }
  if (!isNonEmptyString(input.description)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'description is required' },
    };
  }
  if (input.description.length > MAX_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `description must be at most ${MAX_DESCRIPTION_LENGTH} characters`,
      },
    };
  }
  if (input.status !== undefined) {
    if (typeof input.status !== 'string' || !VALID_STATUSES.has(input.status)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'status must be one of OPEN, IN_PROGRESS, DONE, CANCELLED',
        },
      };
    }
  }

  return {
    ok: true,
    value: {
      tenantId: input.tenantId,
      recordId: input.recordId,
      expectedVersion: input.expectedVersion,
      idempotencyKey: input.idempotencyKey,
      description: input.description,
      ...(input.status !== undefined
        ? { status: input.status as MaintenanceRecordStatus }
        : {}),
    },
  };
}

export class CorrectRecordService {
  constructor(private readonly repo: CorrectRecordRepo) {}

  async correct(req: CorrectRecordRequest): Promise<HandlerResult<CorrectRecordResponse>> {
    const fingerprint = fingerprintOf(req);

    const existing = await this.repo.findIdempotentResult(req.tenantId, req.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey reused with different payload',
          },
        };
      }
      return {
        ok: true,
        value: { record: existing.response.record, idempotentReplay: true },
      };
    }

    const current = await this.repo.findById(req.tenantId, req.recordId);
    if (!current) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'maintenance record not found' },
      };
    }
    if (current.version !== req.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'record version mismatch',
          details: { expectedVersion: req.expectedVersion, actualVersion: current.version },
        },
      };
    }

    const now = new Date().toISOString();
    const updated = await this.repo.update({
      ...current,
      description: req.description,
      status: req.status ?? current.status,
      correctedAt: now,
      version: current.version + 1,
      updatedAt: now,
    });

    const response: CorrectRecordResponse = { record: updated, idempotentReplay: false };
    await this.repo.saveIdempotentResult(
      req.tenantId,
      req.idempotencyKey,
      fingerprint,
      response,
    );
    return { ok: true, value: response };
  }
}

export class InMemoryCorrectRecordRepo implements CorrectRecordRepo {
  private readonly records = new Map<string, MaintenanceRecord>();
  private readonly idempotency = new Map<
    string,
    { fingerprint: string; response: CorrectRecordResponse }
  >();

  seed(record: MaintenanceRecord): void {
    this.records.set(`${record.tenantId}:${record.id}`, { ...record });
  }

  async findById(tenantId: string, recordId: string): Promise<MaintenanceRecord | null> {
    const found = this.records.get(`${tenantId}:${recordId}`);
    return found ? { ...found } : null;
  }

  async update(record: MaintenanceRecord): Promise<MaintenanceRecord> {
    this.records.set(`${record.tenantId}:${record.id}`, { ...record });
    return { ...record };
  }

  async findIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<{ fingerprint: string; response: CorrectRecordResponse } | null> {
    const found = this.idempotency.get(`${tenantId}:${idempotencyKey}`);
    return found ? { ...found } : null;
  }

  async saveIdempotentResult(
    tenantId: string,
    idempotencyKey: string,
    fingerprint: string,
    response: CorrectRecordResponse,
  ): Promise<void> {
    this.idempotency.set(`${tenantId}:${idempotencyKey}`, { fingerprint, response });
  }
}

export interface CorrectRecordHandlerDeps {
  repo: CorrectRecordRepo;
}

export function createCorrectRecordHandler(deps: CorrectRecordHandlerDeps) {
  const service = new CorrectRecordService(deps.repo);
  return async function handle(raw: unknown): Promise<HandlerResult<CorrectRecordResponse>> {
    const validated = validateCorrectRecordRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await service.correct(validated.value);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: err instanceof Error ? err.message : 'unexpected error',
        },
      };
    }
  };
}
