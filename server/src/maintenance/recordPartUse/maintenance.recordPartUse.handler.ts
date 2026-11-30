import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiResult<T> {
  ok: boolean;
  data?: T;
  error?: ApiError;
}

export interface RecordPartUseRequest {
  workOrderId: string;
  partId: string;
  quantity: number;
  unit?: string;
  operatorId: string;
  usedAt?: string;
  idempotencyKey: string;
  remark?: string;
}

export interface PartUseRecord {
  recordId: string;
  workOrderId: string;
  partId: string;
  quantity: number;
  unit: string;
  operatorId: string;
  usedAt: string;
  idempotencyKey: string;
  remark?: string;
  createdAt: string;
}

export interface RecordPartUseResponse {
  record: PartUseRecord;
  duplicated: boolean;
}

export interface WorkOrderRow {
  id: string;
  status: string;
}

export interface PartRow {
  id: string;
  unit: string;
  stock: number;
}

export interface PartUseRepo {
  findWorkOrder(workOrderId: string): Promise<WorkOrderRow | null>;
  findPart(partId: string): Promise<PartRow | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<PartUseRecord | null>;
  insertRecord(record: PartUseRecord): Promise<PartUseRecord>;
  decrementPartStock(partId: string, quantity: number): Promise<void>;
}

export class InMemoryPartUseRepo implements PartUseRepo {
  private readonly workOrders = new Map<string, WorkOrderRow>();
  private readonly parts = new Map<string, PartRow>();
  private readonly records = new Map<string, PartUseRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  seedWorkOrder(row: WorkOrderRow): void {
    this.workOrders.set(row.id, { ...row });
  }

  seedPart(row: PartRow): void {
    this.parts.set(row.id, { ...row });
  }

  async findWorkOrder(workOrderId: string): Promise<WorkOrderRow | null> {
    const row = this.workOrders.get(workOrderId);
    return row ? { ...row } : null;
  }

  async findPart(partId: string): Promise<PartRow | null> {
    const row = this.parts.get(partId);
    return row ? { ...row } : null;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<PartUseRecord | null> {
    const recordId = this.byIdempotencyKey.get(idempotencyKey);
    if (!recordId) {
      return null;
    }
    const record = this.records.get(recordId);
    return record ? { ...record } : null;
  }

  async insertRecord(record: PartUseRecord): Promise<PartUseRecord> {
    this.records.set(record.recordId, { ...record });
    this.byIdempotencyKey.set(record.idempotencyKey, record.recordId);
    return { ...record };
  }

  async decrementPartStock(partId: string, quantity: number): Promise<void> {
    const row = this.parts.get(partId);
    if (!row) {
      return;
    }
    row.stock = row.stock - quantity;
  }
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ApiErrorCode, message: string, details?: Record<string, unknown>): ApiResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

export interface ValidationOutcome {
  valid: boolean;
  error?: ApiError;
  value?: RecordPartUseRequest;
}

export function validateRequest(input: unknown): ValidationOutcome {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { valid: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const errors: Record<string, string> = {};

  if (!isNonEmptyString(raw.workOrderId)) {
    errors.workOrderId = 'workOrderId is required and must be a non-empty string';
  }
  if (!isNonEmptyString(raw.partId)) {
    errors.partId = 'partId is required and must be a non-empty string';
  }
  if (typeof raw.quantity !== 'number' || !Number.isFinite(raw.quantity) || raw.quantity <= 0) {
    errors.quantity = 'quantity must be a positive finite number';
  }
  if (!isNonEmptyString(raw.operatorId)) {
    errors.operatorId = 'operatorId is required and must be a non-empty string';
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    errors.idempotencyKey = 'idempotencyKey is required and must be a non-empty string';
  }
  if (raw.unit !== undefined && !isNonEmptyString(raw.unit)) {
    errors.unit = 'unit must be a non-empty string when provided';
  }
  if (raw.usedAt !== undefined) {
    if (!isNonEmptyString(raw.usedAt) || !ISO_DATE_RE.test(raw.usedAt)) {
      errors.usedAt = 'usedAt must be an ISO-8601 datetime string';
    }
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    errors.remark = 'remark must be a string when provided';
  }

  if (Object.keys(errors).length > 0) {
    return { valid: false, error: { code: 'INVALID_ARGUMENT', message: 'invalid request', details: errors } };
  }

  const value: RecordPartUseRequest = {
    workOrderId: (raw.workOrderId as string).trim(),
    partId: (raw.partId as string).trim(),
    quantity: raw.quantity as number,
    operatorId: (raw.operatorId as string).trim(),
    idempotencyKey: (raw.idempotencyKey as string).trim(),
  };
  if (raw.unit !== undefined) {
    value.unit = (raw.unit as string).trim();
  }
  if (raw.usedAt !== undefined) {
    value.usedAt = raw.usedAt as string;
  }
  if (raw.remark !== undefined) {
    value.remark = raw.remark as string;
  }
  return { valid: true, value };
}

export interface HandlerDeps {
  repo: PartUseRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function recordPartUse(
  input: unknown,
  deps: HandlerDeps,
): Promise<ApiResult<RecordPartUseResponse>> {
  const validation = validateRequest(input);
  if (!validation.valid || !validation.value) {
    return fail(
      'INVALID_ARGUMENT',
      validation.error?.message ?? 'invalid request',
      validation.error?.details,
    );
  }
  const req = validation.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  try {
    const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      return { ok: true, data: { record: existing, duplicated: true } };
    }

    const workOrder = await deps.repo.findWorkOrder(req.workOrderId);
    if (!workOrder) {
      return fail('NOT_FOUND', 'work order not found', { workOrderId: req.workOrderId });
    }
    if (workOrder.status === 'CLOSED' || workOrder.status === 'CANCELLED') {
      return fail('CONFLICT', 'work order is not open for part usage', {
        workOrderId: req.workOrderId,
        status: workOrder.status,
      });
    }

    const part = await deps.repo.findPart(req.partId);
    if (!part) {
      return fail('NOT_FOUND', 'part not found', { partId: req.partId });
    }
    if (part.stock < req.quantity) {
      return fail('CONFLICT', 'insufficient part stock', {
        partId: req.partId,
        stock: part.stock,
        requested: req.quantity,
      });
    }

    const createdAt = now().toISOString();
    const record: PartUseRecord = {
      recordId: newId(),
      workOrderId: req.workOrderId,
      partId: req.partId,
      quantity: req.quantity,
      unit: req.unit ?? part.unit,
      operatorId: req.operatorId,
      usedAt: req.usedAt ?? createdAt,
      idempotencyKey: req.idempotencyKey,
      createdAt,
    };
    if (req.remark !== undefined) {
      record.remark = req.remark;
    }

    const inserted = await deps.repo.insertRecord(record);
    await deps.repo.decrementPartStock(req.partId, req.quantity);
    return { ok: true, data: { record: inserted, duplicated: false } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL', message);
  }
}

export default recordPartUse;
