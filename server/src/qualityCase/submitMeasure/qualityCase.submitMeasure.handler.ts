import { randomUUID } from 'node:crypto';

export type MeasureStatus = 'SUBMITTED' | 'ACCEPTED' | 'REJECTED';

export interface SubmitMeasureRequest {
  caseId: string;
  measureCode: string;
  measureValue: number;
  unit?: string;
  remark?: string;
  operatorId: string;
  idempotencyKey: string;
}

export interface SubmitMeasureResponse {
  measureId: string;
  caseId: string;
  measureCode: string;
  measureValue: number;
  unit: string;
  status: MeasureStatus;
  submittedAt: string;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CASE_NOT_FOUND'
  | 'MEASURE_CODE_UNKNOWN'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ServiceError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: ServiceError };

export interface QualityCaseRecord {
  caseId: string;
  status: 'OPEN' | 'CLOSED';
}

export interface MeasureDefinition {
  measureCode: string;
  unit: string;
  minValue: number;
  maxValue: number;
}

export interface MeasureRecord {
  measureId: string;
  caseId: string;
  measureCode: string;
  measureValue: number;
  unit: string;
  status: MeasureStatus;
  submittedAt: string;
  idempotencyKey: string;
}

export interface QualityCaseRepo {
  findCase(caseId: string): Promise<QualityCaseRecord | null>;
  findMeasureDefinition(measureCode: string): Promise<MeasureDefinition | null>;
  findMeasureByIdempotencyKey(key: string): Promise<MeasureRecord | null>;
  insertMeasure(record: MeasureRecord): Promise<MeasureRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: QualityCaseRepo;
  clock?: Clock;
  idGen?: IdGenerator;
}

const MEASURE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function invalid(message: string, details?: Record<string, unknown>): Result<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validateSubmitMeasureRequest(input: unknown): Result<SubmitMeasureRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return invalid('request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.caseId) || !ID_PATTERN.test(raw.caseId)) {
    return invalid('caseId is required and must match [A-Za-z0-9_-]{1,128}', { field: 'caseId' });
  }
  if (!isNonEmptyString(raw.measureCode) || !MEASURE_CODE_PATTERN.test(raw.measureCode)) {
    return invalid('measureCode is required and must match [A-Z][A-Z0-9_]{1,63}', {
      field: 'measureCode',
    });
  }
  if (!isFiniteNumber(raw.measureValue)) {
    return invalid('measureValue is required and must be a finite number', {
      field: 'measureValue',
    });
  }
  if (raw.unit !== undefined && !isNonEmptyString(raw.unit)) {
    return invalid('unit must be a non-empty string when provided', { field: 'unit' });
  }
  if (raw.remark !== undefined && typeof raw.remark !== 'string') {
    return invalid('remark must be a string when provided', { field: 'remark' });
  }
  if (typeof raw.remark === 'string' && raw.remark.length > 2000) {
    return invalid('remark must be at most 2000 characters', { field: 'remark' });
  }
  if (!isNonEmptyString(raw.operatorId) || !ID_PATTERN.test(raw.operatorId)) {
    return invalid('operatorId is required and must match [A-Za-z0-9_-]{1,128}', {
      field: 'operatorId',
    });
  }
  if (!isNonEmptyString(raw.idempotencyKey) || raw.idempotencyKey.length > 128) {
    return invalid('idempotencyKey is required and must be at most 128 characters', {
      field: 'idempotencyKey',
    });
  }

  const req: SubmitMeasureRequest = {
    caseId: raw.caseId,
    measureCode: raw.measureCode,
    measureValue: raw.measureValue,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (typeof raw.unit === 'string') {
    req.unit = raw.unit;
  }
  if (typeof raw.remark === 'string') {
    req.remark = raw.remark;
  }
  return { ok: true, value: req };
}

export interface SubmitMeasureService {
  submit(input: unknown): Promise<Result<SubmitMeasureResponse>>;
}

export function createSubmitMeasureService(deps: HandlerDeps): SubmitMeasureService {
  const clock: Clock = deps.clock ?? { now: () => new Date() };
  const idGen: IdGenerator = deps.idGen ?? { next: () => randomUUID() };

  return {
    async submit(input: unknown): Promise<Result<SubmitMeasureResponse>> {
      const parsed = validateSubmitMeasureRequest(input);
      if (!parsed.ok) {
        return parsed;
      }
      const req = parsed.value;

      try {
        const existing = await deps.repo.findMeasureByIdempotencyKey(req.idempotencyKey);
        if (existing) {
          if (
            existing.caseId !== req.caseId ||
            existing.measureCode !== req.measureCode ||
            existing.measureValue !== req.measureValue
          ) {
            return {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_CONFLICT',
                message: 'idempotencyKey already used with different payload',
                details: { idempotencyKey: req.idempotencyKey },
              },
            };
          }
          return { ok: true, value: toResponse(existing) };
        }

        const qualityCase = await deps.repo.findCase(req.caseId);
        if (!qualityCase) {
          return {
            ok: false,
            error: {
              code: 'CASE_NOT_FOUND',
              message: `quality case not found: ${req.caseId}`,
              details: { caseId: req.caseId },
            },
          };
        }

        const definition = await deps.repo.findMeasureDefinition(req.measureCode);
        if (!definition) {
          return {
            ok: false,
            error: {
              code: 'MEASURE_CODE_UNKNOWN',
              message: `unknown measure code: ${req.measureCode}`,
              details: { measureCode: req.measureCode },
            },
          };
        }

        if (req.measureValue < definition.minValue || req.measureValue > definition.maxValue) {
          return invalid('measureValue out of allowed range', {
            field: 'measureValue',
            min: definition.minValue,
            max: definition.maxValue,
          });
        }

        const record: MeasureRecord = {
          measureId: idGen.next(),
          caseId: req.caseId,
          measureCode: req.measureCode,
          measureValue: req.measureValue,
          unit: req.unit ?? definition.unit,
          status: 'SUBMITTED',
          submittedAt: clock.now().toISOString(),
          idempotencyKey: req.idempotencyKey,
        };

        const saved = await deps.repo.insertMeasure(record);
        return { ok: true, value: toResponse(saved) };
      } catch (err) {
        return {
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : 'unexpected error',
          },
        };
      }
    },
  };
}

function toResponse(record: MeasureRecord): SubmitMeasureResponse {
  return {
    measureId: record.measureId,
    caseId: record.caseId,
    measureCode: record.measureCode,
    measureValue: record.measureValue,
    unit: record.unit,
    status: record.status,
    submittedAt: record.submittedAt,
    idempotencyKey: record.idempotencyKey,
  };
}

export interface HandlerContext {
  body: unknown;
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

export function createSubmitMeasureHandler(deps: HandlerDeps) {
  const service = createSubmitMeasureService(deps);
  return async function handle(ctx: HandlerContext): Promise<HandlerResponse> {
    const result = await service.submit(ctx.body);
    if (result.ok) {
      return { status: 200, body: { ok: true, data: result.value } };
    }
    const status = statusForError(result.error.code);
    return {
      status,
      body: { ok: false, error: result.error },
    };
  };
}

function statusForError(code: ErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'CASE_NOT_FOUND':
    case 'MEASURE_CODE_UNKNOWN':
      return 404;
    case 'IDEMPOTENCY_CONFLICT':
      return 409;
    case 'INTERNAL_ERROR':
    default:
      return 500;
  }
}
