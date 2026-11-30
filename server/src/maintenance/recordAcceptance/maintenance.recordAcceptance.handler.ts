import { randomUUID } from 'node:crypto';

export type AcceptanceResult = 'PASS' | 'FAIL' | 'CONDITIONAL';

export interface RecordAcceptanceRequest {
  readonly tenantId: string;
  readonly workOrderId: string;
  readonly acceptanceNo: string;
  readonly result: AcceptanceResult;
  readonly inspectorId: string;
  readonly inspectedAt: string;
  readonly remark?: string;
  readonly idempotencyKey: string;
}

export interface RecordAcceptanceResponse {
  readonly acceptanceId: string;
  readonly workOrderId: string;
  readonly acceptanceNo: string;
  readonly result: AcceptanceResult;
  readonly inspectorId: string;
  readonly inspectedAt: string;
  readonly remark: string | null;
  readonly recordedAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_ENUM'
  | 'INVALID_TIMESTAMP'
  | 'WORK_ORDER_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface WorkOrderRecord {
  readonly tenantId: string;
  readonly workOrderId: string;
  readonly status: string;
}

export interface AcceptanceRecord {
  readonly acceptanceId: string;
  readonly tenantId: string;
  readonly workOrderId: string;
  readonly acceptanceNo: string;
  readonly result: AcceptanceResult;
  readonly inspectorId: string;
  readonly inspectedAt: string;
  readonly remark: string | null;
  readonly recordedAt: string;
  readonly idempotencyKey: string;
}

export interface MaintenanceRepo {
  findWorkOrder(tenantId: string, workOrderId: string): Promise<WorkOrderRecord | null>;
  findAcceptanceByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AcceptanceRecord | null>;
  insertAcceptance(record: AcceptanceRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  readonly repo: MaintenanceRepo;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
}

const ACCEPTANCE_RESULTS: readonly AcceptanceResult[] = ['PASS', 'FAIL', 'CONDITIONAL'];
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isAcceptanceResult(value: unknown): value is AcceptanceResult {
  return typeof value === 'string' && (ACCEPTANCE_RESULTS as readonly string[]).includes(value);
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_8601_RE.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return details === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, details } };
}

interface ValidatedInput {
  readonly tenantId: string;
  readonly workOrderId: string;
  readonly acceptanceNo: string;
  readonly result: AcceptanceResult;
  readonly inspectorId: string;
  readonly inspectedAt: string;
  readonly remark: string | null;
  readonly idempotencyKey: string;
}

function validate(raw: unknown): HandlerResult<ValidatedInput> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be a JSON object');
  }
  const input = raw as Record<string, unknown>;

  const requiredStrings: readonly (keyof ValidatedInput)[] = [
    'tenantId',
    'workOrderId',
    'acceptanceNo',
    'inspectorId',
    'idempotencyKey',
  ];
  for (const field of requiredStrings) {
    if (!isNonEmptyString(input[field])) {
      return fail('MISSING_FIELD', `field '${field}' is required and must be a non-empty string`, {
        field,
      });
    }
  }

  if (!isAcceptanceResult(input['result'])) {
    return fail('INVALID_ENUM', "field 'result' must be one of PASS|FAIL|CONDITIONAL", {
      field: 'result',
      allowed: ACCEPTANCE_RESULTS,
    });
  }

  if (!isIsoTimestamp(input['inspectedAt'])) {
    return fail('INVALID_TIMESTAMP', "field 'inspectedAt' must be an ISO-8601 timestamp", {
      field: 'inspectedAt',
    });
  }

  let remark: string | null = null;
  if (input['remark'] !== undefined && input['remark'] !== null) {
    if (typeof input['remark'] !== 'string') {
      return fail('INVALID_ARGUMENT', "field 'remark' must be a string when provided", {
        field: 'remark',
      });
    }
    const trimmed = input['remark'].trim();
    remark = trimmed.length > 0 ? trimmed : null;
  }

  return {
    ok: true,
    value: {
      tenantId: (input['tenantId'] as string).trim(),
      workOrderId: (input['workOrderId'] as string).trim(),
      acceptanceNo: (input['acceptanceNo'] as string).trim(),
      result: input['result'] as AcceptanceResult,
      inspectorId: (input['inspectorId'] as string).trim(),
      inspectedAt: input['inspectedAt'] as string,
      remark,
      idempotencyKey: (input['idempotencyKey'] as string).trim(),
    },
  };
}

function toResponse(record: AcceptanceRecord, idempotentReplay: boolean): RecordAcceptanceResponse {
  return {
    acceptanceId: record.acceptanceId,
    workOrderId: record.workOrderId,
    acceptanceNo: record.acceptanceNo,
    result: record.result,
    inspectorId: record.inspectorId,
    inspectedAt: record.inspectedAt,
    remark: record.remark,
    recordedAt: record.recordedAt,
    idempotentReplay,
  };
}

function samePayload(record: AcceptanceRecord, input: ValidatedInput): boolean {
  return (
    record.workOrderId === input.workOrderId &&
    record.acceptanceNo === input.acceptanceNo &&
    record.result === input.result &&
    record.inspectorId === input.inspectorId &&
    record.inspectedAt === input.inspectedAt &&
    record.remark === input.remark
  );
}

export function createRecordAcceptanceHandler(
  deps: HandlerDeps,
): (raw: unknown) => Promise<HandlerResult<RecordAcceptanceResponse>> {
  const clock: Clock = deps.clock ?? { now: () => new Date() };
  const idGenerator: IdGenerator = deps.idGenerator ?? { next: () => randomUUID() };

  return async function recordAcceptance(raw: unknown): Promise<HandlerResult<RecordAcceptanceResponse>> {
    const validated = validate(raw);
    if (!validated.ok) {
      return validated;
    }
    const input = validated.value;

    try {
      const existing = await deps.repo.findAcceptanceByIdempotencyKey(
        input.tenantId,
        input.idempotencyKey,
      );
      if (existing !== null) {
        if (!samePayload(existing, input)) {
          return fail(
            'IDEMPOTENCY_CONFLICT',
            'idempotencyKey already used with a different payload',
            { idempotencyKey: input.idempotencyKey, acceptanceId: existing.acceptanceId },
          );
        }
        return { ok: true, value: toResponse(existing, true) };
      }

      const workOrder = await deps.repo.findWorkOrder(input.tenantId, input.workOrderId);
      if (workOrder === null) {
        return fail('WORK_ORDER_NOT_FOUND', 'work order not found for tenant', {
          workOrderId: input.workOrderId,
        });
      }

      const record: AcceptanceRecord = {
        acceptanceId: idGenerator.next(),
        tenantId: input.tenantId,
        workOrderId: input.workOrderId,
        acceptanceNo: input.acceptanceNo,
        result: input.result,
        inspectorId: input.inspectorId,
        inspectedAt: input.inspectedAt,
        remark: input.remark,
        recordedAt: clock.now().toISOString(),
        idempotencyKey: input.idempotencyKey,
      };

      await deps.repo.insertAcceptance(record);
      return { ok: true, value: toResponse(record, false) };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}
