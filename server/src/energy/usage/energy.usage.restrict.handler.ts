import { randomUUID } from 'node:crypto';

export type EnergyUsageRestrictErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_RESTRICTED'
  | 'INTERNAL';

export interface EnergyUsageRestrictRequest {
  readonly tenantId: string;
  readonly meterId: string;
  readonly reason: string;
  readonly effectiveFrom?: string;
  readonly operatorId: string;
  readonly requestId?: string;
}

export interface EnergyUsageRestrictResponse {
  readonly restrictionId: string;
  readonly tenantId: string;
  readonly meterId: string;
  readonly status: 'RESTRICTED';
  readonly reason: string;
  readonly effectiveFrom: string;
  readonly operatorId: string;
  readonly createdAt: string;
  readonly idempotentReplay: boolean;
}

export interface EnergyUsageRestrictError {
  readonly code: EnergyUsageRestrictErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type EnergyUsageRestrictResult =
  | { readonly ok: true; readonly value: EnergyUsageRestrictResponse }
  | { readonly ok: false; readonly error: EnergyUsageRestrictError };

export interface EnergyUsageRestrictRecord {
  readonly restrictionId: string;
  readonly tenantId: string;
  readonly meterId: string;
  readonly status: 'RESTRICTED';
  readonly reason: string;
  readonly effectiveFrom: string;
  readonly operatorId: string;
  readonly createdAt: string;
  readonly requestId: string;
}

export interface EnergyUsageRestrictRepo {
  findActiveByMeter(tenantId: string, meterId: string): Promise<EnergyUsageRestrictRecord | undefined>;
  findByIdempotencyKey(tenantId: string, requestId: string): Promise<EnergyUsageRestrictRecord | undefined>;
  insert(record: EnergyUsageRestrictRecord): Promise<EnergyUsageRestrictRecord>;
}

export interface EnergyUsageRestrictDeps {
  readonly repo: EnergyUsageRestrictRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const TENANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const METER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,127}$/;
const OPERATOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{1,127}$/;
const REASON_MAX = 512;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function invalid(message: string, details?: Record<string, unknown>): EnergyUsageRestrictResult {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, ...(details ? { details } : {}) } };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseEffectiveFrom(raw: unknown, now: Date): string | EnergyUsageRestrictError {
  if (raw === undefined || raw === null) {
    return now.toISOString();
  }
  if (typeof raw !== 'string') {
    return { code: 'INVALID_ARGUMENT', message: 'effectiveFrom must be an ISO-8601 string' };
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return { code: 'INVALID_ARGUMENT', message: 'effectiveFrom is not a valid ISO-8601 timestamp' };
  }
  return parsed.toISOString();
}

function isError(value: unknown): value is EnergyUsageRestrictError {
  return typeof value === 'object' && value !== null && 'code' in value && 'message' in value;
}

export function validateEnergyUsageRestrictRequest(
  input: unknown,
  now: Date,
): { ok: true; value: Required<Omit<EnergyUsageRestrictRequest, 'effectiveFrom'>> & { effectiveFrom: string } } | { ok: false; error: EnergyUsageRestrictError } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const body = input as Record<string, unknown>;

  if (!isNonEmptyString(body.tenantId) || !TENANT_ID_RE.test(body.tenantId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'tenantId is invalid', details: { field: 'tenantId' } } };
  }
  if (!isNonEmptyString(body.meterId) || !METER_ID_RE.test(body.meterId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'meterId is invalid', details: { field: 'meterId' } } };
  }
  if (!isNonEmptyString(body.reason) || body.reason.trim().length > REASON_MAX) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `reason must be a non-empty string up to ${REASON_MAX} chars`, details: { field: 'reason' } } };
  }
  if (!isNonEmptyString(body.operatorId) || !OPERATOR_ID_RE.test(body.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid', details: { field: 'operatorId' } } };
  }
  if (body.requestId !== undefined && (!isNonEmptyString(body.requestId) || !REQUEST_ID_RE.test(body.requestId))) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'requestId is invalid', details: { field: 'requestId' } } };
  }

  const effectiveFrom = parseEffectiveFrom(body.effectiveFrom, now);
  if (isError(effectiveFrom)) {
    return { ok: false, error: effectiveFrom };
  }

  return {
    ok: true,
    value: {
      tenantId: body.tenantId,
      meterId: body.meterId,
      reason: body.reason.trim(),
      operatorId: body.operatorId,
      requestId: isNonEmptyString(body.requestId) ? body.requestId : randomUUID(),
      effectiveFrom,
    },
  };
}

function toResponse(record: EnergyUsageRestrictRecord, idempotentReplay: boolean): EnergyUsageRestrictResponse {
  return {
    restrictionId: record.restrictionId,
    tenantId: record.tenantId,
    meterId: record.meterId,
    status: record.status,
    reason: record.reason,
    effectiveFrom: record.effectiveFrom,
    operatorId: record.operatorId,
    createdAt: record.createdAt,
    idempotentReplay,
  };
}

export async function energyUsageRestrict(
  input: unknown,
  deps: EnergyUsageRestrictDeps,
): Promise<EnergyUsageRestrictResult> {
  const now = (deps.now ?? (() => new Date()))();
  const validated = validateEnergyUsageRestrictRequest(input, now);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  const req = validated.value;

  try {
    const replay = await deps.repo.findByIdempotencyKey(req.tenantId, req.requestId);
    if (replay) {
      return { ok: true, value: toResponse(replay, true) };
    }

    const active = await deps.repo.findActiveByMeter(req.tenantId, req.meterId);
    if (active) {
      return {
        ok: false,
        error: {
          code: 'ALREADY_RESTRICTED',
          message: 'meter already has an active usage restriction',
          details: { restrictionId: active.restrictionId, meterId: req.meterId },
        },
      };
    }

    const record: EnergyUsageRestrictRecord = {
      restrictionId: (deps.newId ?? randomUUID)(),
      tenantId: req.tenantId,
      meterId: req.meterId,
      status: 'RESTRICTED',
      reason: req.reason,
      effectiveFrom: req.effectiveFrom,
      operatorId: req.operatorId,
      createdAt: now.toISOString(),
      requestId: req.requestId,
    };

    const inserted = await deps.repo.insert(record);
    return { ok: true, value: toResponse(inserted, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected repository failure';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export class InMemoryEnergyUsageRestrictRepo implements EnergyUsageRestrictRepo {
  private readonly byIdempotency = new Map<string, EnergyUsageRestrictRecord>();
  private readonly byMeter = new Map<string, EnergyUsageRestrictRecord>();

  private static meterKey(tenantId: string, meterId: string): string {
    return `${tenantId}::${meterId}`;
  }

  private static idemKey(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async findActiveByMeter(tenantId: string, meterId: string): Promise<EnergyUsageRestrictRecord | undefined> {
    return this.byMeter.get(InMemoryEnergyUsageRestrictRepo.meterKey(tenantId, meterId));
  }

  async findByIdempotencyKey(tenantId: string, requestId: string): Promise<EnergyUsageRestrictRecord | undefined> {
    return this.byIdempotency.get(InMemoryEnergyUsageRestrictRepo.idemKey(tenantId, requestId));
  }

  async insert(record: EnergyUsageRestrictRecord): Promise<EnergyUsageRestrictRecord> {
    this.byIdempotency.set(InMemoryEnergyUsageRestrictRepo.idemKey(record.tenantId, record.requestId), record);
    this.byMeter.set(InMemoryEnergyUsageRestrictRepo.meterKey(record.tenantId, record.meterId), record);
    return record;
  }
}
