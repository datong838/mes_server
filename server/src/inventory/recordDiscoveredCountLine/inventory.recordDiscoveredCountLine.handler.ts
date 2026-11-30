import { randomUUID } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface RecordDiscoveredCountLineRequest {
  tenantId: string;
  countSessionId: string;
  lineNo: number;
  sku: string;
  locationId: string;
  discoveredQuantity: number;
  uom: string;
  idempotencyKey: string;
  recordedBy: string;
  recordedAt?: string;
  note?: string;
}

export interface RecordDiscoveredCountLineResponse {
  lineId: string;
  countSessionId: string;
  lineNo: number;
  sku: string;
  locationId: string;
  discoveredQuantity: number;
  uom: string;
  status: 'RECORDED';
  recordedBy: string;
  recordedAt: string;
  idempotencyKey: string;
  replayed: boolean;
}

export interface CountSessionRecord {
  tenantId: string;
  countSessionId: string;
  status: 'OPEN' | 'CLOSED';
}

export interface CountLineRecord {
  tenantId: string;
  lineId: string;
  countSessionId: string;
  lineNo: number;
  sku: string;
  locationId: string;
  discoveredQuantity: number;
  uom: string;
  status: 'RECORDED';
  recordedBy: string;
  recordedAt: string;
  idempotencyKey: string;
}

export interface InventoryRepo {
  findSession(tenantId: string, countSessionId: string): Promise<CountSessionRecord | null>;
  findLineByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CountLineRecord | null>;
  findLineBySessionAndLineNo(
    tenantId: string,
    countSessionId: string,
    lineNo: number,
  ): Promise<CountLineRecord | null>;
  insertLine(line: CountLineRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: InventoryRepo;
  clock?: Clock;
  ids?: IdGenerator;
}

const UOM_PATTERN = /^[A-Z]{1,8}$/;
const SKU_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

export function validateRequest(
  input: unknown,
): HandlerResult<RecordDiscoveredCountLineRequest> {
  if (typeof input !== 'object' || input === null) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;
  const errors: Record<string, string> = {};

  if (!isNonEmptyString(raw.tenantId) || !ID_PATTERN.test(raw.tenantId)) {
    errors.tenantId = 'tenantId must be a non-empty identifier string';
  }
  if (!isNonEmptyString(raw.countSessionId) || !ID_PATTERN.test(raw.countSessionId)) {
    errors.countSessionId = 'countSessionId must be a non-empty identifier string';
  }
  if (!isFiniteNumber(raw.lineNo) || !Number.isInteger(raw.lineNo) || raw.lineNo <= 0) {
    errors.lineNo = 'lineNo must be a positive integer';
  }
  if (!isNonEmptyString(raw.sku) || !SKU_PATTERN.test(raw.sku)) {
    errors.sku = 'sku must match /^[A-Za-z0-9._-]{1,64}$/';
  }
  if (!isNonEmptyString(raw.locationId) || !ID_PATTERN.test(raw.locationId)) {
    errors.locationId = 'locationId must be a non-empty identifier string';
  }
  if (!isFiniteNumber(raw.discoveredQuantity) || raw.discoveredQuantity < 0) {
    errors.discoveredQuantity = 'discoveredQuantity must be a finite number >= 0';
  }
  if (!isNonEmptyString(raw.uom) || !UOM_PATTERN.test(raw.uom)) {
    errors.uom = 'uom must match /^[A-Z]{1,8}$/';
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !ID_PATTERN.test(raw.idempotencyKey)) {
    errors.idempotencyKey = 'idempotencyKey must be a non-empty identifier string';
  }
  if (!isNonEmptyString(raw.recordedBy) || !ID_PATTERN.test(raw.recordedBy)) {
    errors.recordedBy = 'recordedBy must be a non-empty identifier string';
  }
  if (raw.recordedAt !== undefined) {
    if (!isNonEmptyString(raw.recordedAt) || Number.isNaN(Date.parse(raw.recordedAt))) {
      errors.recordedAt = 'recordedAt must be an ISO-8601 timestamp when provided';
    }
  }
  if (raw.note !== undefined && typeof raw.note !== 'string') {
    errors.note = 'note must be a string when provided';
  }

  if (Object.keys(errors).length > 0) {
    return fail('INVALID_ARGUMENT', 'request validation failed', errors);
  }

  const req: RecordDiscoveredCountLineRequest = {
    tenantId: raw.tenantId as string,
    countSessionId: raw.countSessionId as string,
    lineNo: raw.lineNo as number,
    sku: raw.sku as string,
    locationId: raw.locationId as string,
    discoveredQuantity: raw.discoveredQuantity as number,
    uom: raw.uom as string,
    idempotencyKey: raw.idempotencyKey as string,
    recordedBy: raw.recordedBy as string,
  };
  if (typeof raw.recordedAt === 'string') {
    req.recordedAt = raw.recordedAt;
  }
  if (typeof raw.note === 'string') {
    req.note = raw.note;
  }
  return { ok: true, data: req };
}

function toResponse(line: CountLineRecord, replayed: boolean): RecordDiscoveredCountLineResponse {
  return {
    lineId: line.lineId,
    countSessionId: line.countSessionId,
    lineNo: line.lineNo,
    sku: line.sku,
    locationId: line.locationId,
    discoveredQuantity: line.discoveredQuantity,
    uom: line.uom,
    status: line.status,
    recordedBy: line.recordedBy,
    recordedAt: line.recordedAt,
    idempotencyKey: line.idempotencyKey,
    replayed,
  };
}

export async function recordDiscoveredCountLine(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<RecordDiscoveredCountLineResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;
  const clock: Clock = deps.clock ?? { now: () => new Date() };
  const ids: IdGenerator = deps.ids ?? { next: () => randomUUID() };

  try {
    const existing = await deps.repo.findLineByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (existing) {
      if (
        existing.countSessionId !== req.countSessionId ||
        existing.lineNo !== req.lineNo ||
        existing.sku !== req.sku ||
        existing.locationId !== req.locationId
      ) {
        return fail('CONFLICT', 'idempotencyKey already used for a different count line', {
          idempotencyKey: req.idempotencyKey,
          existingLineId: existing.lineId,
        });
      }
      return { ok: true, data: toResponse(existing, true) };
    }

    const session = await deps.repo.findSession(req.tenantId, req.countSessionId);
    if (!session) {
      return fail('NOT_FOUND', 'count session not found', {
        countSessionId: req.countSessionId,
      });
    }
    if (session.status !== 'OPEN') {
      return fail('CONFLICT', 'count session is not open', {
        countSessionId: req.countSessionId,
        status: session.status,
      });
    }

    const duplicateLine = await deps.repo.findLineBySessionAndLineNo(
      req.tenantId,
      req.countSessionId,
      req.lineNo,
    );
    if (duplicateLine) {
      return fail('CONFLICT', 'lineNo already recorded for this count session', {
        countSessionId: req.countSessionId,
        lineNo: req.lineNo,
        existingLineId: duplicateLine.lineId,
      });
    }

    const recordedAt = req.recordedAt ?? clock.now().toISOString();
    const line: CountLineRecord = {
      tenantId: req.tenantId,
      lineId: ids.next(),
      countSessionId: req.countSessionId,
      lineNo: req.lineNo,
      sku: req.sku,
      locationId: req.locationId,
      discoveredQuantity: req.discoveredQuantity,
      uom: req.uom,
      status: 'RECORDED',
      recordedBy: req.recordedBy,
      recordedAt,
      idempotencyKey: req.idempotencyKey,
    };

    await deps.repo.insertLine(line);
    return { ok: true, data: toResponse(line, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected repository failure';
    return fail('INTERNAL', message);
  }
}

export default recordDiscoveredCountLine;
