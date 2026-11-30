import { randomUUID } from 'node:crypto';

export type ApplyRetirementStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface ApplyRetirementRequest {
  readonly masterDataId: string;
  readonly applicantId: string;
  readonly reason: string;
  readonly effectiveDate: string;
  readonly idempotencyKey: string;
}

export interface ApplyRetirementRecord {
  readonly retirementId: string;
  readonly masterDataId: string;
  readonly applicantId: string;
  readonly reason: string;
  readonly effectiveDate: string;
  readonly status: ApplyRetirementStatus;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface ApplyRetirementResponse {
  readonly retirementId: string;
  readonly masterDataId: string;
  readonly status: ApplyRetirementStatus;
  readonly effectiveDate: string;
  readonly createdAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MASTER_DATA_NOT_FOUND'
  | 'MASTER_DATA_ALREADY_RETIRED'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface MasterDataRow {
  readonly masterDataId: string;
  readonly retired: boolean;
}

export interface RepoPort {
  findMasterData(masterDataId: string): Promise<MasterDataRow | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<ApplyRetirementRecord | null>;
  insertRetirement(record: ApplyRetirementRecord): Promise<void>;
}

export interface ClockPort {
  now(): Date;
}

export interface IdPort {
  next(): string;
}

export interface HandlerDeps {
  readonly repo: RepoPort;
  readonly clock: ClockPort;
  readonly id: IdPort;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REASON_LEN = 500;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidIsoDate(v: string): boolean {
  if (!ISO_DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

export function validateRequest(input: unknown): HandlerResult<ApplyRetirementRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of ['masterDataId', 'applicantId', 'reason', 'effectiveDate', 'idempotencyKey']) {
    if (!isNonEmptyString(raw[field])) missing.push(field);
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'missing or empty required fields', details: { missing } },
    };
  }
  const masterDataId = raw['masterDataId'] as string;
  const applicantId = raw['applicantId'] as string;
  const reason = (raw['reason'] as string).trim();
  const effectiveDate = raw['effectiveDate'] as string;
  const idempotencyKey = raw['idempotencyKey'] as string;

  if (reason.length > MAX_REASON_LEN) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `reason exceeds ${MAX_REASON_LEN} characters`,
        details: { length: reason.length },
      },
    };
  }
  if (!isValidIsoDate(effectiveDate)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'effectiveDate must be a valid ISO date (YYYY-MM-DD)', details: { effectiveDate } },
    };
  }
  return { ok: true, value: { masterDataId, applicantId, reason, effectiveDate, idempotencyKey } };
}

export function createApplyRetirementHandler(deps: HandlerDeps) {
  return async function applyRetirement(input: unknown): Promise<HandlerResult<ApplyRetirementResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) return validated;
    const req = validated.value;

    const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (existing.masterDataId !== req.masterDataId || existing.applicantId !== req.applicantId) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different request',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return {
        ok: true,
        value: {
          retirementId: existing.retirementId,
          masterDataId: existing.masterDataId,
          status: existing.status,
          effectiveDate: existing.effectiveDate,
          createdAt: existing.createdAt,
          idempotentReplay: true,
        },
      };
    }

    const masterData = await deps.repo.findMasterData(req.masterDataId);
    if (!masterData) {
      return {
        ok: false,
        error: { code: 'MASTER_DATA_NOT_FOUND', message: 'master data not found', details: { masterDataId: req.masterDataId } },
      };
    }
    if (masterData.retired) {
      return {
        ok: false,
        error: {
          code: 'MASTER_DATA_ALREADY_RETIRED',
          message: 'master data is already retired',
          details: { masterDataId: req.masterDataId },
        },
      };
    }

    const createdAt = deps.clock.now().toISOString();
    const record: ApplyRetirementRecord = {
      retirementId: deps.id.next(),
      masterDataId: req.masterDataId,
      applicantId: req.applicantId,
      reason: req.reason,
      effectiveDate: req.effectiveDate,
      status: 'PENDING',
      idempotencyKey: req.idempotencyKey,
      createdAt,
    };
    await deps.repo.insertRetirement(record);

    return {
      ok: true,
      value: {
        retirementId: record.retirementId,
        masterDataId: record.masterDataId,
        status: record.status,
        effectiveDate: record.effectiveDate,
        createdAt: record.createdAt,
        idempotentReplay: false,
      },
    };
  };
}

export function createInMemoryRepo(seed: readonly MasterDataRow[] = []): RepoPort {
  const masterData = new Map<string, MasterDataRow>();
  for (const row of seed) masterData.set(row.masterDataId, row);
  const byIdempotencyKey = new Map<string, ApplyRetirementRecord>();
  return {
    async findMasterData(masterDataId: string): Promise<MasterDataRow | null> {
      return masterData.get(masterDataId) ?? null;
    },
    async findByIdempotencyKey(idempotencyKey: string): Promise<ApplyRetirementRecord | null> {
      return byIdempotencyKey.get(idempotencyKey) ?? null;
    },
    async insertRetirement(record: ApplyRetirementRecord): Promise<void> {
      if (byIdempotencyKey.has(record.idempotencyKey)) {
        throw new Error(`duplicate idempotencyKey: ${record.idempotencyKey}`);
      }
      byIdempotencyKey.set(record.idempotencyKey, record);
    },
  };
}

export function createFixedClock(iso: string): ClockPort {
  const fixed = new Date(iso);
  return { now: () => new Date(fixed.getTime()) };
}

export function createSequentialId(prefix = 'RET'): IdPort {
  let seq = 0;
  return {
    next: () => {
      seq += 1;
      return `${prefix}-${String(seq).padStart(6, '0')}-${randomUUID().slice(0, 8)}`;
    },
  };
}
