import { randomUUID } from 'node:crypto';

export interface FinishExecutionInput {
  executionId: string;
  workOrderId: string;
  operatorId: string;
  finishedQuantity: number;
  scrapQuantity?: number;
  finishedAt?: string;
  remark?: string;
}

export interface FinishExecutionResult {
  executionId: string;
  workOrderId: string;
  operatorId: string;
  finishedQuantity: number;
  scrapQuantity: number;
  finishedAt: string;
  status: 'FINISHED';
  remark: string | null;
  idempotent: boolean;
}

export type HandlerErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ExecutionRecord {
  executionId: string;
  workOrderId: string;
  operatorId: string;
  finishedQuantity: number;
  scrapQuantity: number;
  finishedAt: string;
  status: 'IN_PROGRESS' | 'FINISHED';
  remark: string | null;
}

export interface FinishExecutionRepo {
  findById(executionId: string): Promise<ExecutionRecord | null>;
  markFinished(
    executionId: string,
    patch: {
      finishedQuantity: number;
      scrapQuantity: number;
      finishedAt: string;
      remark: string | null;
    },
  ): Promise<ExecutionRecord>;
}

export interface FinishExecutionDeps {
  repo: FinishExecutionRepo;
  newId?: () => string;
  now?: () => Date;
}

function isMoldError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(
  code: HandlerErrorCode,
  message: string,
  details?: Record<string, unknown>,
): HandlerResult<never> {
  const error: HandlerError = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validate(
  input: unknown,
): HandlerResult<FinishExecutionInput> | FinishExecutionInput {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_INPUT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.executionId)) {
    return fail('INVALID_INPUT', 'executionId is required', {
      field: 'executionId',
    });
  }
  if (!isNonEmptyString(raw.workOrderId)) {
    return fail('INVALID_INPUT', 'workOrderId is required', {
      field: 'workOrderId',
    });
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return fail('INVALID_INPUT', 'operatorId is required', {
      field: 'operatorId',
    });
  }
  if (!isFiniteNumber(raw.finishedQuantity) || raw.finishedQuantity <= 0) {
    return fail('INVALID_INPUT', 'finishedQuantity must be a positive number', {
      field: 'finishedQuantity',
    });
  }

  let scrapQuantity = 0;
  if (raw.scrapQuantity !== undefined && raw.scrapQuantity !== null) {
    if (!isFiniteNumber(raw.scrapQuantity) || raw.scrapQuantity < 0) {
      return fail('INVALID_INPUT', 'scrapQuantity must be a non-negative number', {
        field: 'scrapQuantity',
      });
    }
    scrapQuantity = raw.scrapQuantity;
  }

  let finishedAt: string | undefined;
  if (raw.finishedAt !== undefined && raw.finishedAt !== null) {
    if (!isNonEmptyString(raw.finishedAt)) {
      return fail('INVALID_INPUT', 'finishedAt must be a non-empty string', {
        field: 'finishedAt',
      });
    }
    const parsed = Date.parse(raw.finishedAt);
    if (Number.isNaN(parsed)) {
      return fail('INVALID_INPUT', 'finishedAt must be a valid ISO date', {
        field: 'finishedAt',
      });
    }
    finishedAt = new Date(parsed).toISOString();
  }

  let remark: string | undefined;
  if (raw.remark !== undefined && raw.remark !== null) {
    if (typeof raw.remark !== 'string') {
      return fail('INVALID_INPUT', 'remark must be a string', {
        field: 'remark',
      });
    }
    remark = raw.remark;
  }

  const validated: FinishExecutionInput = {
    executionId: raw.executionId,
    workOrderId: raw.workOrderId,
    operatorId: raw.operatorId,
    finishedQuantity: raw.finishedQuantity,
    scrapQuantity,
  };
  if (finishedAt !== undefined) {
    validated.finishedAt = finishedAt;
  }
  if (remark !== undefined) {
    validated.remark = remark;
  }
  return validated;
}

function toResult(
  record: ExecutionRecord,
  idempotent: boolean,
): FinishExecutionResult {
  return {
    executionId: record.executionId,
    workOrderId: record.workOrderId,
    operatorId: record.operatorId,
    finishedQuantity: record.finishedQuantity,
    scrapQuantity: record.scrapQuantity,
    finishedAt: record.finishedAt,
    status: 'FINISHED',
    remark: record.remark,
    idempotent,
  };
}

export async function finishExecution(
  input: unknown,
  deps: FinishExecutionDeps,
): Promise<HandlerResult<FinishExecutionResult>> {
  const validated = validate(input);
  if ((validated as { ok?: unknown }).ok === false) {
    return validated as HandlerResult<FinishExecutionResult>;
  }
  const payload = validated as FinishExecutionInput;

  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    const existing = await deps.repo.findById(payload.executionId);
    if (existing === null) {
      return fail('NOT_FOUND', 'execution not found', {
        executionId: payload.executionId,
      });
    }

    if (existing.workOrderId !== payload.workOrderId) {
      return fail('CONFLICT', 'workOrderId does not match execution', {
        executionId: payload.executionId,
        expectedWorkOrderId: existing.workOrderId,
      });
    }

    if (existing.status === 'FINISHED') {
      return { ok: true, data: toResult(existing, true) };
    }

    const finishedAt = payload.finishedAt ?? now().toISOString();
    const remark = payload.remark ?? null;
    const scrapQuantity = payload.scrapQuantity ?? 0;

    const updated = await deps.repo.markFinished(payload.executionId, {
      finishedQuantity: payload.finishedQuantity,
      scrapQuantity,
      finishedAt,
      remark,
    });

    if (updated.status !== 'FINISHED') {
      return fail('INTERNAL', 'execution was not marked finished', {
        executionId: payload.executionId,
        traceId: newId(),
      });
    }

    return { ok: true, data: toResult(updated, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return fail('INTERNAL', 'failed to finish execution', {
      executionId: payload.executionId,
      traceId: newId(),
      cause: message,
    });
  }
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return isMoldError(v);
}
