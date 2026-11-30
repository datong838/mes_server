import { randomUUID } from 'node:crypto';

export type MaintenanceReportStatus = 'draft' | 'submitted' | 'approved' | 'rejected';

export interface MaintenanceReportRequest {
  reportId?: string;
  assetId: string;
  workOrderId: string;
  reportedBy: string;
  reportedAt: string;
  summary: string;
  details?: string;
  status?: MaintenanceReportStatus;
  idempotencyKey?: string;
}

export interface MaintenanceReportRecord {
  reportId: string;
  assetId: string;
  workOrderId: string;
  reportedBy: string;
  reportedAt: string;
  summary: string;
  details: string;
  status: MaintenanceReportStatus;
  createdAt: string;
  updatedAt: string;
}

export interface MaintenanceReportResponse {
  ok: true;
  report: MaintenanceReportRecord;
  idempotentReplay: boolean;
}

export type MaintenanceReportErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_STATUS'
  | 'DUPLICATE_REPORT'
  | 'INTERNAL_ERROR';

export interface MaintenanceReportError {
  ok: false;
  code: MaintenanceReportErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type MaintenanceReportResult = MaintenanceReportResponse | MaintenanceReportError;

export interface MaintenanceReportRepo {
  findByIdempotencyKey(key: string): Promise<MaintenanceReportRecord | undefined>;
  findByWorkOrder(workOrderId: string): Promise<MaintenanceReportRecord | undefined>;
  insert(record: MaintenanceReportRecord, idempotencyKey: string): Promise<void>;
}

export class InMemoryMaintenanceReportRepo implements MaintenanceReportRepo {
  private readonly byIdempotencyKey = new Map<string, MaintenanceReportRecord>();
  private readonly byWorkOrder = new Map<string, MaintenanceReportRecord>();

  async findByIdempotencyKey(key: string): Promise<MaintenanceReportRecord | undefined> {
    return this.byIdempotencyKey.get(key);
  }

  async findByWorkOrder(workOrderId: string): Promise<MaintenanceReportRecord | undefined> {
    return this.byWorkOrder.get(workOrderId);
  }

  async insert(record: MaintenanceReportRecord, idempotencyKey: string): Promise<void> {
    this.byIdempotencyKey.set(idempotencyKey, record);
    this.byWorkOrder.set(record.workOrderId, record);
  }
}

const VALID_STATUSES: readonly MaintenanceReportStatus[] = ['draft', 'submitted', 'approved', 'rejected'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed);
}

function fail(code: MaintenanceReportErrorCode, message: string, details?: Record<string, unknown>): MaintenanceReportError {
  return details === undefined ? { ok: false, code, message } : { ok: false, code, message, details };
}

interface ValidatedInput {
  assetId: string;
  workOrderId: string;
  reportedBy: string;
  reportedAt: string;
  summary: string;
  details: string;
  status: MaintenanceReportStatus;
  idempotencyKey: string;
}

function validate(input: unknown): { ok: true; value: ValidatedInput } | MaintenanceReportError {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be a JSON object');
  }
  const raw = input as Record<string, unknown>;

  const missing: string[] = [];
  for (const field of ['assetId', 'workOrderId', 'reportedBy', 'reportedAt', 'summary'] as const) {
    if (!isNonEmptyString(raw[field])) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    return fail('MISSING_FIELD', `missing or empty required field(s): ${missing.join(', ')}`, { fields: missing });
  }

  if (!isValidTimestamp(raw['reportedAt'])) {
    return fail('INVALID_TIMESTAMP', 'reportedAt must be a valid ISO-8601 timestamp');
  }

  let status: MaintenanceReportStatus = 'submitted';
  if (raw['status'] !== undefined) {
    if (typeof raw['status'] !== 'string' || !VALID_STATUSES.includes(raw['status'] as MaintenanceReportStatus)) {
      return fail('INVALID_STATUS', `status must be one of: ${VALID_STATUSES.join(', ')}`);
    }
    status = raw['status'] as MaintenanceReportStatus;
  }

  const details = raw['details'] === undefined ? '' : raw['details'];
  if (typeof details !== 'string') {
    return fail('INVALID_ARGUMENT', 'details must be a string when provided');
  }

  const idempotencyKey = isNonEmptyString(raw['idempotencyKey'])
    ? raw['idempotencyKey']
    : `wo:${raw['workOrderId'] as string}`;

  return {
    ok: true,
    value: {
      assetId: (raw['assetId'] as string).trim(),
      workOrderId: (raw['workOrderId'] as string).trim(),
      reportedBy: (raw['reportedBy'] as string).trim(),
      reportedAt: raw['reportedAt'] as string,
      summary: (raw['summary'] as string).trim(),
      details,
      status,
      idempotencyKey,
    },
  };
}

export interface MaintenanceReportHandlerDeps {
  repo?: MaintenanceReportRepo;
  now?: () => Date;
  newId?: () => string;
}

export class MaintenanceReportHandler {
  private readonly repo: MaintenanceReportRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: MaintenanceReportHandlerDeps = {}) {
    this.repo = deps.repo ?? new InMemoryMaintenanceReportRepo();
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async handle(input: unknown): Promise<MaintenanceReportResult> {
    const validated = validate(input);
    if ('ok' in validated && validated.ok === false) {
      return validated;
    }
    const value = (validated as { ok: true; value: ValidatedInput }).value;

    try {
      const existingByKey = await this.repo.findByIdempotencyKey(value.idempotencyKey);
      if (existingByKey !== undefined) {
        return { ok: true, report: existingByKey, idempotentReplay: true };
      }

      const existingByWorkOrder = await this.repo.findByWorkOrder(value.workOrderId);
      if (existingByWorkOrder !== undefined) {
        return fail('DUPLICATE_REPORT', 'a maintenance report already exists for this work order', {
          workOrderId: value.workOrderId,
          existingReportId: existingByWorkOrder.reportId,
        });
      }

      const timestamp = this.now().toISOString();
      const record: MaintenanceReportRecord = {
        reportId: this.newId(),
        assetId: value.assetId,
        workOrderId: value.workOrderId,
        reportedBy: value.reportedBy,
        reportedAt: value.reportedAt,
        summary: value.summary,
        details: value.details,
        status: value.status,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      await this.repo.insert(record, value.idempotencyKey);
      return { ok: true, report: record, idempotentReplay: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      return fail('INTERNAL_ERROR', 'failed to persist maintenance report', { cause: message });
    }
  }
}

export function createMaintenanceReportHandler(deps: MaintenanceReportHandlerDeps = {}): MaintenanceReportHandler {
  return new MaintenanceReportHandler(deps);
}

export async function maintenanceReport(input: unknown, deps: MaintenanceReportHandlerDeps = {}): Promise<MaintenanceReportResult> {
  return createMaintenanceReportHandler(deps).handle(input);
}
