import { randomUUID } from 'node:crypto';

export type HandoverMode = 'DIRECT' | 'STAGED';

export interface RegisterDirectHandoverRequest {
  subcontractId: string;
  handoverNo: string;
  handoverMode: HandoverMode;
  fromPartyId: string;
  toPartyId: string;
  handoverAt: string;
  quantity: number;
  unit: string;
  operatorId: string;
  remark?: string;
  idempotencyKey: string;
}

export interface RegisterDirectHandoverResponse {
  handoverId: string;
  subcontractId: string;
  handoverNo: string;
  status: 'REGISTERED';
  registeredAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'SUBCONTRACT_NOT_FOUND'
  | 'HANDOVER_NO_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface HandoverRecord {
  handoverId: string;
  subcontractId: string;
  handoverNo: string;
  handoverMode: HandoverMode;
  fromPartyId: string;
  toPartyId: string;
  handoverAt: string;
  quantity: number;
  unit: string;
  operatorId: string;
  remark: string | null;
  status: 'REGISTERED';
  registeredAt: string;
  idempotencyKey: string;
}

export interface SubcontractRepo {
  exists(subcontractId: string): Promise<boolean>;
}

export interface HandoverRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<HandoverRecord | null>;
  findByHandoverNo(handoverNo: string): Promise<HandoverRecord | null>;
  insert(record: HandoverRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  subcontractRepo: SubcontractRepo;
  handoverRepo: HandoverRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const HANDOVER_MODES: readonly HandoverMode[] = ['DIRECT', 'STAGED'];
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_8601_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) } };
}

export function validateRequest(input: unknown): HandlerResult<RegisterDirectHandoverRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return invalid('request body must be a plain object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['subcontractId'])) {
    return invalid('subcontractId is required and must be a non-empty string');
  }
  if (!isNonEmptyString(raw['handoverNo'])) {
    return invalid('handoverNo is required and must be a non-empty string');
  }
  if (typeof raw['handoverMode'] !== 'string' || !HANDOVER_MODES.includes(raw['handoverMode'] as HandoverMode)) {
    return invalid('handoverMode must be one of DIRECT|STAGED', { allowed: HANDOVER_MODES });
  }
  if (!isNonEmptyString(raw['fromPartyId'])) {
    return invalid('fromPartyId is required and must be a non-empty string');
  }
  if (!isNonEmptyString(raw['toPartyId'])) {
    return invalid('toPartyId is required and must be a non-empty string');
  }
  if (raw['fromPartyId'] === raw['toPartyId']) {
    return invalid('fromPartyId and toPartyId must differ');
  }
  if (!isIsoTimestamp(raw['handoverAt'])) {
    return invalid('handoverAt must be an ISO-8601 timestamp');
  }
  if (!isPositiveFiniteNumber(raw['quantity'])) {
    return invalid('quantity must be a positive finite number');
  }
  if (!isNonEmptyString(raw['unit'])) {
    return invalid('unit is required and must be a non-empty string');
  }
  if (!isNonEmptyString(raw['operatorId'])) {
    return invalid('operatorId is required and must be a non-empty string');
  }
  if (raw['remark'] !== undefined && raw['remark'] !== null && typeof raw['remark'] !== 'string') {
    return invalid('remark must be a string when provided');
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return { ok: false, error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'idempotencyKey is required' } };
  }

  const remark = typeof raw['remark'] === 'string' ? raw['remark'] : undefined;

  return {
    ok: true,
    data: {
      subcontractId: raw['subcontractId'],
      handoverNo: raw['handoverNo'].trim(),
      handoverMode: raw['handoverMode'] as HandoverMode,
      fromPartyId: raw['fromPartyId'],
      toPartyId: raw['toPartyId'],
      handoverAt: raw['handoverAt'],
      quantity: raw['quantity'],
      unit: raw['unit'],
      operatorId: raw['operatorId'],
      ...(remark !== undefined ? { remark } : {}),
      idempotencyKey: raw['idempotencyKey'],
    },
  };
}

function toResponse(record: HandoverRecord, replay: boolean): RegisterDirectHandoverResponse {
  return {
    handoverId: record.handoverId,
    subcontractId: record.subcontractId,
    handoverNo: record.handoverNo,
    status: record.status,
    registeredAt: record.registeredAt,
    idempotentReplay: replay,
  };
}

export async function registerDirectHandover(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<RegisterDirectHandoverResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  try {
    const existing = await deps.handoverRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      return { ok: true, data: toResponse(existing, true) };
    }

    const subcontractExists = await deps.subcontractRepo.exists(req.subcontractId);
    if (!subcontractExists) {
      return {
        ok: false,
        error: {
          code: 'SUBCONTRACT_NOT_FOUND',
          message: `subcontract ${req.subcontractId} not found`,
          details: { subcontractId: req.subcontractId },
        },
      };
    }

    const noConflict = await deps.handoverRepo.findByHandoverNo(req.handoverNo);
    if (noConflict) {
      return {
        ok: false,
        error: {
          code: 'HANDOVER_NO_CONFLICT',
          message: `handoverNo ${req.handoverNo} already registered`,
          details: { handoverNo: req.handoverNo, handoverId: noConflict.handoverId },
        },
      };
    }

    const record: HandoverRecord = {
      handoverId: deps.idGenerator.next(),
      subcontractId: req.subcontractId,
      handoverNo: req.handoverNo,
      handoverMode: req.handoverMode,
      fromPartyId: req.fromPartyId,
      toPartyId: req.toPartyId,
      handoverAt: req.handoverAt,
      quantity: req.quantity,
      unit: req.unit,
      operatorId: req.operatorId,
      remark: req.remark ?? null,
      status: 'REGISTERED',
      registeredAt: deps.clock.now().toISOString(),
      idempotencyKey: req.idempotencyKey,
    };

    await deps.handoverRepo.insert(record);
    return { ok: true, data: toResponse(record, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
  }
}

export function createInMemoryDeps(options?: {
  subcontractIds?: readonly string[];
  now?: Date;
}): HandlerDeps {
  const subcontracts = new Set<string>(options?.subcontractIds ?? []);
  const records: HandoverRecord[] = [];
  const fixedNow = options?.now ?? new Date('2024-01-01T00:00:00.000Z');

  return {
    subcontractRepo: {
      async exists(subcontractId: string): Promise<boolean> {
        return subcontracts.has(subcontractId);
      },
    },
    handoverRepo: {
      async findByIdempotencyKey(idempotencyKey: string): Promise<HandoverRecord | null> {
        return records.find((r) => r.idempotencyKey === idempotencyKey) ?? null;
      },
      async findByHandoverNo(handoverNo: string): Promise<HandoverRecord | null> {
        return records.find((r) => r.handoverNo === handoverNo) ?? null;
      },
      async insert(record: HandoverRecord): Promise<void> {
        records.push(record);
      },
    },
    clock: {
      now(): Date {
        return fixedNow;
      },
    },
    idGenerator: {
      next(): string {
        return randomUUID();
      },
    },
  };
}
