import { randomUUID } from 'node:crypto';

export type CommissioningStatus = 'PENDING' | 'IN_PROGRESS' | 'PASSED' | 'FAILED';

export interface RecordCommissioningRequest {
  equipmentId: string;
  commissioningNo: string;
  operatorId: string;
  commissionedAt: string;
  status: CommissioningStatus;
  remark?: string;
  idempotencyKey: string;
}

export interface CommissioningRecord {
  id: string;
  equipmentId: string;
  commissioningNo: string;
  operatorId: string;
  commissionedAt: string;
  status: CommissioningStatus;
  remark: string | null;
  idempotencyKey: string;
  createdAt: string;
}

export interface RecordCommissioningResponse {
  code: 'OK' | 'CREATED';
  record: CommissioningRecord;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_COMMISSIONING_NO'
  | 'EQUIPMENT_NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface EquipmentRepo {
  exists(equipmentId: string): Promise<boolean>;
}

export interface CommissioningRepo {
  findByIdempotencyKey(key: string): Promise<CommissioningRecord | null>;
  findByCommissioningNo(commissioningNo: string): Promise<CommissioningRecord | null>;
  insert(record: CommissioningRecord): Promise<CommissioningRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  equipmentRepo: EquipmentRepo;
  commissioningRepo: CommissioningRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const STATUSES: readonly CommissioningStatus[] = ['PENDING', 'IN_PROGRESS', 'PASSED', 'FAILED'];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && ISO_DATE_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function isStatus(value: unknown): value is CommissioningStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

export function validateRequest(input: unknown): HandlerResult<RecordCommissioningRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];

  if (!isNonEmptyString(raw.equipmentId)) missing.push('equipmentId');
  if (!isNonEmptyString(raw.commissioningNo)) missing.push('commissioningNo');
  if (!isNonEmptyString(raw.operatorId)) missing.push('operatorId');
  if (!isIsoDate(raw.commissionedAt)) missing.push('commissionedAt');
  if (!isStatus(raw.status)) missing.push('status');
  if (!isNonEmptyString(raw.idempotencyKey)) missing.push('idempotencyKey');

  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `invalid or missing fields: ${missing.join(', ')}`,
        details: { fields: missing },
      },
    };
  }

  if (raw.remark !== undefined && raw.remark !== null && typeof raw.remark !== 'string') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string when provided', details: { fields: ['remark'] } },
    };
  }

  return {
    ok: true,
    value: {
      equipmentId: (raw.equipmentId as string).trim(),
      commissioningNo: (raw.commissioningNo as string).trim(),
      operatorId: (raw.operatorId as string).trim(),
      commissionedAt: raw.commissionedAt as string,
      status: raw.status as CommissioningStatus,
      remark: typeof raw.remark === 'string' ? raw.remark : undefined,
      idempotencyKey: (raw.idempotencyKey as string).trim(),
    },
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export async function recordCommissioning(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RecordCommissioningResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;

  try {
    const existingByKey = await deps.commissioningRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existingByKey) {
      return { ok: true, value: { code: 'OK', record: existingByKey } };
    }

    const equipmentExists = await deps.equipmentRepo.exists(req.equipmentId);
    if (!equipmentExists) {
      return {
        ok: false,
        error: {
          code: 'EQUIPMENT_NOT_FOUND',
          message: `equipment not found: ${req.equipmentId}`,
          details: { equipmentId: req.equipmentId },
        },
      };
    }

    const existingByNo = await deps.commissioningRepo.findByCommissioningNo(req.commissioningNo);
    if (existingByNo) {
      return {
        ok: false,
        error: {
          code: 'DUPLICATE_COMMISSIONING_NO',
          message: `commissioningNo already recorded: ${req.commissioningNo}`,
          details: { commissioningNo: req.commissioningNo },
        },
      };
    }

    const record: CommissioningRecord = {
      id: idGenerator.next(),
      equipmentId: req.equipmentId,
      commissioningNo: req.commissioningNo,
      operatorId: req.operatorId,
      commissionedAt: req.commissionedAt,
      status: req.status,
      remark: req.remark ?? null,
      idempotencyKey: req.idempotencyKey,
      createdAt: clock.now().toISOString(),
    };

    const inserted = await deps.commissioningRepo.insert(record);
    return { ok: true, value: { code: 'CREATED', record: inserted } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export const handler = recordCommissioning;
