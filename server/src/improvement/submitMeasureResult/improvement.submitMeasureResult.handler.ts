import { randomUUID } from 'node:crypto';

export type MeasureResultStatus = 'submitted' | 'accepted' | 'rejected';

export interface SubmitMeasureResultRequest {
  improvementId: string;
  measureId: string;
  operatorId: string;
  resultValue: number;
  resultUnit: string;
  remark?: string;
  idempotencyKey: string;
}

export interface SubmitMeasureResultResponse {
  recordId: string;
  improvementId: string;
  measureId: string;
  status: MeasureResultStatus;
  submittedAt: string;
  idempotentReplay: boolean;
}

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

export interface MeasureResultRecord {
  recordId: string;
  improvementId: string;
  measureId: string;
  operatorId: string;
  resultValue: number;
  resultUnit: string;
  remark: string | null;
  status: MeasureResultStatus;
  submittedAt: string;
  idempotencyKey: string;
}

export interface ImprovementRepo {
  improvementExists(improvementId: string): Promise<boolean>;
  measureBelongsToImprovement(improvementId: string, measureId: string): Promise<boolean>;
}

export interface MeasureResultRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<MeasureResultRecord | null>;
  insert(record: MeasureResultRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface SubmitMeasureResultDeps {
  improvementRepo: ImprovementRepo;
  measureResultRepo: MeasureResultRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UNIT_PATTERN = /^[A-Za-z%\u00b0/]{1,16}$/;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_REMARK_LENGTH = 500;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<SubmitMeasureResultRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.improvementId) || !ID_PATTERN.test(raw.improvementId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'improvementId is invalid', details: { field: 'improvementId' } } };
  }
  if (!isNonEmptyString(raw.measureId) || !ID_PATTERN.test(raw.measureId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'measureId is invalid', details: { field: 'measureId' } } };
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is invalid', details: { field: 'operatorId' } } };
  }
  if (typeof raw.resultValue !== 'number' || !Number.isFinite(raw.resultValue)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'resultValue must be a finite number', details: { field: 'resultValue' } } };
  }
  if (!isNonEmptyString(raw.resultUnit) || !UNIT_PATTERN.test(raw.resultUnit)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'resultUnit is invalid', details: { field: 'resultUnit' } } };
  }
  if (raw.remark !== undefined && raw.remark !== null) {
    if (typeof raw.remark !== 'string' || raw.remark.length > MAX_REMARK_LENGTH) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'remark is invalid', details: { field: 'remark', maxLength: MAX_REMARK_LENGTH } } };
    }
  }
  if (!isNonEmptyString(raw.idempotencyKey) || !IDEMPOTENCY_PATTERN.test(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid', details: { field: 'idempotencyKey' } } };
  }

  const remark = typeof raw.remark === 'string' ? raw.remark : undefined;

  return {
    ok: true,
    data: {
      improvementId: raw.improvementId,
      measureId: raw.measureId,
      operatorId: raw.operatorId,
      resultValue: raw.resultValue,
      resultUnit: raw.resultUnit,
      ...(remark !== undefined ? { remark } : {}),
      idempotencyKey: raw.idempotencyKey,
    },
  };
}

function toResponse(record: MeasureResultRecord, idempotentReplay: boolean): SubmitMeasureResultResponse {
  return {
    recordId: record.recordId,
    improvementId: record.improvementId,
    measureId: record.measureId,
    status: record.status,
    submittedAt: record.submittedAt,
    idempotentReplay,
  };
}

export async function submitMeasureResult(
  deps: SubmitMeasureResultDeps,
  input: unknown,
): Promise<HandlerResult<SubmitMeasureResultResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  try {
    const existing = await deps.measureResultRepo.findByIdempotencyKey(req.idempotencyKey);
    if (existing !== null) {
      if (existing.improvementId !== req.improvementId || existing.measureId !== req.measureId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'idempotencyKey already used for a different measure result',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: toResponse(existing, true) };
    }

    const improvementOk = await deps.improvementRepo.improvementExists(req.improvementId);
    if (!improvementOk) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'improvement not found', details: { improvementId: req.improvementId } },
      };
    }

    const measureOk = await deps.improvementRepo.measureBelongsToImprovement(req.improvementId, req.measureId);
    if (!measureOk) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'measure not found under improvement',
          details: { improvementId: req.improvementId, measureId: req.measureId },
        },
      };
    }

    const submittedAt = deps.clock.now().toISOString();
    const record: MeasureResultRecord = {
      recordId: deps.idGenerator.next(),
      improvementId: req.improvementId,
      measureId: req.measureId,
      operatorId: req.operatorId,
      resultValue: req.resultValue,
      resultUnit: req.resultUnit,
      remark: req.remark ?? null,
      status: 'submitted',
      submittedAt,
      idempotencyKey: req.idempotencyKey,
    };

    await deps.measureResultRepo.insert(record);

    return { ok: true, data: toResponse(record, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export function createDefaultDeps(): SubmitMeasureResultDeps {
  const improvements = new Map<string, Set<string>>();
  const byIdempotencyKey = new Map<string, MeasureResultRecord>();

  return {
    improvementRepo: {
      async improvementExists(improvementId: string): Promise<boolean> {
        return improvements.has(improvementId);
      },
      async measureBelongsToImprovement(improvementId: string, measureId: string): Promise<boolean> {
        const set = improvements.get(improvementId);
        return set !== undefined && set.has(measureId);
      },
    },
    measureResultRepo: {
      async findByIdempotencyKey(idempotencyKey: string): Promise<MeasureResultRecord | null> {
        return byIdempotencyKey.get(idempotencyKey) ?? null;
      },
      async insert(record: MeasureResultRecord): Promise<void> {
        if (byIdempotencyKey.has(record.idempotencyKey)) {
          throw new Error('duplicate idempotencyKey');
        }
        byIdempotencyKey.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => new Date() },
    idGenerator: { next: () => randomUUID() },
  };
}
