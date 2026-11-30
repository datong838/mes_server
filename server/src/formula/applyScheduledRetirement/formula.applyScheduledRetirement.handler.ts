import { randomUUID } from 'node:crypto';

export type ApplyScheduledRetirementRequest = {
  formulaId: string;
  effectiveDate: string;
  retirementReason: string;
  requestedBy: string;
  idempotencyKey: string;
};

export type ApplyScheduledRetirementResponse = {
  applicationId: string;
  formulaId: string;
  status: 'SCHEDULED';
  effectiveDate: string;
  retirementReason: string;
  requestedBy: string;
  createdAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'FORMULA_NOT_FOUND'
  | 'FORMULA_ALREADY_RETIRED'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

export type FormulaRecord = {
  formulaId: string;
  status: 'ACTIVE' | 'RETIRED' | 'SCHEDULED_RETIREMENT';
};

export type RetirementApplicationRecord = {
  applicationId: string;
  formulaId: string;
  status: 'SCHEDULED';
  effectiveDate: string;
  retirementReason: string;
  requestedBy: string;
  idempotencyKey: string;
  createdAt: string;
};

export interface FormulaRepo {
  findFormula(formulaId: string): Promise<FormulaRecord | null>;
  findApplicationByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<RetirementApplicationRecord | null>;
  insertApplication(
    record: RetirementApplicationRecord,
  ): Promise<RetirementApplicationRecord>;
  markFormulaScheduledRetirement(formulaId: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export type HandlerDeps = {
  repo: FormulaRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
};

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    return false;
  }
  return parsed.toISOString().slice(0, 10) === value;
}

function validateRequest(
  input: unknown,
): HandlerResult<ApplyScheduledRetirementRequest> {
  if (typeof input !== 'object' || input === null) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'request body must be an object',
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.formulaId)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'formulaId is required and must be a non-empty string',
    };
  }
  if (!isNonEmptyString(raw.effectiveDate) || !isValidIsoDate(raw.effectiveDate)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'effectiveDate is required and must be a valid ISO date (YYYY-MM-DD)',
    };
  }
  if (!isNonEmptyString(raw.retirementReason)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'retirementReason is required and must be a non-empty string',
    };
  }
  if (!isNonEmptyString(raw.requestedBy)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'requestedBy is required and must be a non-empty string',
    };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'idempotencyKey is required and must be a non-empty string',
    };
  }

  return {
    ok: true,
    value: {
      formulaId: raw.formulaId.trim(),
      effectiveDate: raw.effectiveDate,
      retirementReason: raw.retirementReason.trim(),
      requestedBy: raw.requestedBy.trim(),
      idempotencyKey: raw.idempotencyKey.trim(),
    },
  };
}

function toResponse(
  record: RetirementApplicationRecord,
): ApplyScheduledRetirementResponse {
  return {
    applicationId: record.applicationId,
    formulaId: record.formulaId,
    status: record.status,
    effectiveDate: record.effectiveDate,
    retirementReason: record.retirementReason,
    requestedBy: record.requestedBy,
    createdAt: record.createdAt,
  };
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export async function applyScheduledRetirement(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<ApplyScheduledRetirementResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;

  try {
    const existing = await deps.repo.findApplicationByIdempotencyKey(
      req.idempotencyKey,
    );
    if (existing) {
      if (existing.formulaId !== req.formulaId) {
        return {
          ok: false,
          code: 'DUPLICATE_REQUEST',
          message:
            'idempotencyKey already used for a different formula application',
        };
      }
      return { ok: true, value: toResponse(existing) };
    }

    const formula = await deps.repo.findFormula(req.formulaId);
    if (!formula) {
      return {
        ok: false,
        code: 'FORMULA_NOT_FOUND',
        message: `formula ${req.formulaId} not found`,
      };
    }
    if (formula.status === 'RETIRED') {
      return {
        ok: false,
        code: 'FORMULA_ALREADY_RETIRED',
        message: `formula ${req.formulaId} is already retired`,
      };
    }
    if (formula.status === 'SCHEDULED_RETIREMENT') {
      return {
        ok: false,
        code: 'FORMULA_ALREADY_RETIRED',
        message: `formula ${req.formulaId} already has a scheduled retirement`,
      };
    }

    const record: RetirementApplicationRecord = {
      applicationId: idGenerator.next(),
      formulaId: req.formulaId,
      status: 'SCHEDULED',
      effectiveDate: req.effectiveDate,
      retirementReason: req.retirementReason,
      requestedBy: req.requestedBy,
      idempotencyKey: req.idempotencyKey,
      createdAt: clock.now().toISOString(),
    };

    const inserted = await deps.repo.insertApplication(record);
    await deps.repo.markFormulaScheduledRetirement(req.formulaId);

    return { ok: true, value: toResponse(inserted) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, code: 'INTERNAL_ERROR', message };
  }
}

export default applyScheduledRetirement;
