import { randomUUID } from 'node:crypto';

export type AuxMaterialConsumptionStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED';

export interface ConfirmConsumptionRequest {
  readonly consumptionId: string;
  readonly materialId: string;
  readonly quantity: number;
  readonly unit: string;
  readonly operatorId: string;
  readonly idempotencyKey: string;
  readonly remark?: string;
}

export interface ConfirmConsumptionResponse {
  readonly consumptionId: string;
  readonly status: AuxMaterialConsumptionStatus;
  readonly confirmedAt: string;
  readonly idempotencyKey: string;
  readonly replayed: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INTERNAL';

export interface ServiceError {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly message: string;
}

export interface ServiceSuccess {
  readonly ok: true;
  readonly data: ConfirmConsumptionResponse;
}

export type ServiceResult = ServiceSuccess | ServiceError;

export interface ConsumptionRecord {
  readonly consumptionId: string;
  readonly materialId: string;
  readonly quantity: number;
  readonly unit: string;
  readonly operatorId: string;
  readonly status: AuxMaterialConsumptionStatus;
  readonly confirmedAt: string | null;
  readonly idempotencyKey: string | null;
  readonly remark: string | null;
}

export interface ConsumptionRepo {
  findById(consumptionId: string): Promise<ConsumptionRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<ConsumptionRecord | null>;
  confirm(consumptionId: string, idempotencyKey: string, confirmedAt: string): Promise<ConsumptionRecord>;
}

export class InMemoryConsumptionRepo implements ConsumptionRepo {
  private readonly records = new Map<string, ConsumptionRecord>();

  constructor(seed: readonly ConsumptionRecord[] = []) {
    for (const record of seed) {
      this.records.set(record.consumptionId, record);
    }
  }

  async findById(consumptionId: string): Promise<ConsumptionRecord | null> {
    return this.records.get(consumptionId) ?? null;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<ConsumptionRecord | null> {
    for (const record of this.records.values()) {
      if (record.idempotencyKey === idempotencyKey) {
        return record;
      }
    }
    return null;
  }

  async confirm(consumptionId: string, idempotencyKey: string, confirmedAt: string): Promise<ConsumptionRecord> {
    const existing = this.records.get(consumptionId);
    if (existing == null) {
      throw new Error(`consumption record not found: ${consumptionId}`);
    }
    const updated: ConsumptionRecord = {
      ...existing,
      status: 'CONFIRMED',
      confirmedAt,
      idempotencyKey,
    };
    this.records.set(consumptionId, updated);
    return updated;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function validateRequest(input: unknown): { ok: true; value: ConfirmConsumptionRequest } | ServiceError {
  if (input == null || typeof input !== 'object') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.consumptionId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'consumptionId is required' };
  }
  if (!isNonEmptyString(raw.materialId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'materialId is required' };
  }
  if (typeof raw.quantity !== 'number' || !Number.isFinite(raw.quantity) || raw.quantity <= 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'quantity must be a positive number' };
  }
  if (!isNonEmptyString(raw.unit)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'unit is required' };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is required' };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided' };
  }

  const value: ConfirmConsumptionRequest = {
    consumptionId: raw.consumptionId,
    materialId: raw.materialId,
    quantity: raw.quantity,
    unit: raw.unit,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
    ...(typeof raw.remark === 'string' ? { remark: raw.remark } : {}),
  };
  return { ok: true, value };
}

export interface ConfirmConsumptionDeps {
  readonly repo: ConsumptionRepo;
  readonly now?: () => Date;
}

function toResponse(record: ConsumptionRecord, replayed: boolean): ConfirmConsumptionResponse {
  return {
    consumptionId: record.consumptionId,
    status: record.status,
    confirmedAt: record.confirmedAt ?? '',
    idempotencyKey: record.idempotencyKey ?? '',
    replayed,
  };
}

export async function confirmConsumptionService(
  request: ConfirmConsumptionRequest,
  deps: ConfirmConsumptionDeps,
): Promise<ServiceResult> {
  const now = deps.now ?? (() => new Date());

  const byKey = await deps.repo.findByIdempotencyKey(request.idempotencyKey);
  if (byKey != null) {
    if (byKey.consumptionId !== request.consumptionId) {
      return {
        ok: false,
        code: 'IDEMPOTENCY_MISMATCH',
        message: 'idempotencyKey already used by another consumption',
      };
    }
    return { ok: true, data: toResponse(byKey, true) };
  }

  const record = await deps.repo.findById(request.consumptionId);
  if (record == null) {
    return { ok: false, code: 'NOT_FOUND', message: 'consumption record not found' };
  }
  if (record.materialId !== request.materialId) {
    return { ok: false, code: 'CONFLICT', message: 'materialId does not match consumption record' };
  }
  if (record.status === 'CANCELLED') {
    return { ok: false, code: 'CONFLICT', message: 'consumption record is cancelled' };
  }
  if (record.status === 'CONFIRMED') {
    return { ok: true, data: toResponse(record, true) };
  }

  const confirmedAt = now().toISOString();
  const updated = await deps.repo.confirm(request.consumptionId, request.idempotencyKey, confirmedAt);
  return { ok: true, data: toResponse(updated, false) };
}

export interface HandlerContext {
  readonly traceId?: string;
}

export interface HandlerResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function statusForCode(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT':
    case 'IDEMPOTENCY_MISMATCH':
      return 409;
    case 'INTERNAL':
    default:
      return 500;
  }
}

export async function handler(
  input: unknown,
  deps: ConfirmConsumptionDeps,
  context: HandlerContext = {},
): Promise<HandlerResult> {
  const validated = validateRequest(input);
  if ((validated as { ok?: unknown }).ok === false) {
    const err = validated as ServiceError;
    return {
      status: statusForCode(err.code),
      body: { ok: false, code: err.code, message: err.message, traceId: context.traceId ?? null },
    };
  }

  const request = (validated as { ok: true; value: ConfirmConsumptionRequest }).value;
  try {
    const result = await confirmConsumptionService(request, deps);
    if (result.ok) {
      return {
        status: 200,
        body: { ok: true, data: result.data, traceId: context.traceId ?? null },
      };
    }
    return {
      status: statusForCode(result.code),
      body: { ok: false, code: result.code, message: result.message, traceId: context.traceId ?? null },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unexpected error';
    return {
      status: 500,
      body: { ok: false, code: 'INTERNAL', message, traceId: context.traceId ?? null },
    };
  }
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
