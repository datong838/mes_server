import { randomUUID } from 'node:crypto';

export type AuxMaterialReturnQualityStatus = 'PENDING' | 'RESOLVED' | 'REJECTED';

export interface ResolveReturnQualityRequest {
  returnId: string;
  resolution: 'ACCEPT' | 'REJECT';
  qualityGrade?: 'A' | 'B' | 'C' | 'SCRAP';
  remark?: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface ResolveReturnQualityResponse {
  returnId: string;
  status: AuxMaterialReturnQualityStatus;
  qualityGrade: 'A' | 'B' | 'C' | 'SCRAP' | null;
  resolvedAt: string;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RETURN_NOT_FOUND'
  | 'ALREADY_RESOLVED'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ReturnRecord {
  returnId: string;
  status: AuxMaterialReturnQualityStatus;
  qualityGrade: 'A' | 'B' | 'C' | 'SCRAP' | null;
  resolvedAt: string | null;
  idempotencyKey: string | null;
}

export interface ReturnRepo {
  findById(returnId: string): Promise<ReturnRecord | null>;
  save(record: ReturnRecord): Promise<void>;
}

export class InMemoryReturnRepo implements ReturnRepo {
  private readonly store = new Map<string, ReturnRecord>();

  constructor(seed: ReturnRecord[] = []) {
    for (const record of seed) {
      this.store.set(record.returnId, { ...record });
    }
  }

  async findById(returnId: string): Promise<ReturnRecord | null> {
    const found = this.store.get(returnId);
    return found ? { ...found } : null;
  }

  async save(record: ReturnRecord): Promise<void> {
    this.store.set(record.returnId, { ...record });
  }
}

const RESOLUTIONS = ['ACCEPT', 'REJECT'] as const;
const GRADES = ['A', 'B', 'C', 'SCRAP'] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<ResolveReturnQualityRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.returnId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'returnId is required' } };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (typeof raw.resolution !== 'string' || !(RESOLUTIONS as readonly string[]).includes(raw.resolution)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'resolution must be ACCEPT or REJECT' } };
  }
  if (raw.qualityGrade !== undefined && raw.qualityGrade !== null) {
    if (typeof raw.qualityGrade !== 'string' || !(GRADES as readonly string[]).includes(raw.qualityGrade)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'qualityGrade must be A, B, C or SCRAP' } };
    }
  }
  if (raw.remark !== undefined && raw.remark !== null && typeof raw.remark !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string' } };
  }

  const resolution = raw.resolution as 'ACCEPT' | 'REJECT';
  if (resolution === 'ACCEPT' && (raw.qualityGrade === undefined || raw.qualityGrade === null)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'qualityGrade is required when resolution is ACCEPT' } };
  }

  return {
    ok: true,
    value: {
      returnId: raw.returnId,
      resolution,
      qualityGrade: (raw.qualityGrade as 'A' | 'B' | 'C' | 'SCRAP' | undefined) ?? undefined,
      remark: (raw.remark as string | undefined) ?? undefined,
      operatorId: raw.operatorId,
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

export interface ResolveReturnQualityDeps {
  repo: ReturnRepo;
  now?: () => Date;
}

export async function resolveReturnQuality(
  input: unknown,
  deps: ResolveReturnQualityDeps,
): Promise<HandlerResult<ResolveReturnQualityResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());

  const record = await deps.repo.findById(req.returnId);
  if (!record) {
    return { ok: false, error: { code: 'RETURN_NOT_FOUND', message: `return ${req.returnId} not found` } };
  }

  if (record.status !== 'PENDING') {
    if (record.idempotencyKey === req.idempotencyKey) {
      return {
        ok: true,
        value: {
          returnId: record.returnId,
          status: record.status,
          qualityGrade: record.qualityGrade,
          resolvedAt: record.resolvedAt ?? now().toISOString(),
          idempotencyKey: req.idempotencyKey,
        },
      };
    }
    return {
      ok: false,
      error: { code: 'ALREADY_RESOLVED', message: `return ${req.returnId} already resolved` },
    };
  }

  if (record.idempotencyKey !== null && record.idempotencyKey !== req.idempotencyKey) {
    return {
      ok: false,
      error: { code: 'IDEMPOTENCY_CONFLICT', message: 'idempotencyKey mismatch for pending return' },
    };
  }

  const resolvedAt = now().toISOString();
  const nextStatus: AuxMaterialReturnQualityStatus = req.resolution === 'ACCEPT' ? 'RESOLVED' : 'REJECTED';
  const nextGrade = req.resolution === 'ACCEPT' ? (req.qualityGrade ?? null) : null;

  const updated: ReturnRecord = {
    returnId: record.returnId,
    status: nextStatus,
    qualityGrade: nextGrade,
    resolvedAt,
    idempotencyKey: req.idempotencyKey,
  };
  await deps.repo.save(updated);

  return {
    ok: true,
    value: {
      returnId: updated.returnId,
      status: updated.status,
      qualityGrade: updated.qualityGrade,
      resolvedAt,
      idempotencyKey: req.idempotencyKey,
    },
  };
}

export function createResolveReturnQualityHandler(deps: ResolveReturnQualityDeps) {
  return async (input: unknown): Promise<HandlerResult<ResolveReturnQualityResponse>> => {
    return resolveReturnQuality(input, deps);
  };
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
