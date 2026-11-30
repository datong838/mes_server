import { randomUUID } from 'node:crypto';

export type InspectionResultStatus = 'PASS' | 'FAIL' | 'REWORK';

export interface SubmitResultInput {
  inspectionId: string;
  itemId: string;
  status: InspectionResultStatus;
  measuredValue?: number | null;
  remark?: string | null;
  operatorId: string;
  idempotencyKey: string;
}

export interface SubmitResultRecord {
  resultId: string;
  inspectionId: string;
  itemId: string;
  status: InspectionResultStatus;
  measuredValue: number | null;
  remark: string | null;
  operatorId: string;
  idempotencyKey: string;
  submittedAt: string;
}

export interface SubmitResultResponse {
  code: 'OK';
  data: SubmitResultRecord;
  idempotentReplay: boolean;
}

export type SubmitResultErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INSPECTION_NOT_FOUND'
  | 'ITEM_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT';

export class SubmitResultError extends Error {
  public readonly code: SubmitResultErrorCode;
  public readonly details: Record<string, unknown>;

  constructor(code: SubmitResultErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SubmitResultError';
    this.code = code;
    this.details = details;
  }
}

export interface InspectionRepo {
  inspectionExists(inspectionId: string): Promise<boolean>;
  itemExists(inspectionId: string, itemId: string): Promise<boolean>;
  findByIdempotencyKey(idempotencyKey: string): Promise<SubmitResultRecord | null>;
  insertResult(record: SubmitResultRecord): Promise<SubmitResultRecord>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface SubmitResultDeps {
  repo: InspectionRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const STATUS_SET: ReadonlySet<string> = new Set<InspectionResultStatus>(['PASS', 'FAIL', 'REWORK']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertValidInput(raw: unknown): SubmitResultInput {
  if (typeof raw !== 'object' || raw === null) {
    throw new SubmitResultError('INVALID_ARGUMENT', 'payload must be an object');
  }
  const input = raw as Record<string, unknown>;

  if (!isNonEmptyString(input.inspectionId)) {
    throw new SubmitResultError('INVALID_ARGUMENT', 'inspectionId is required', { field: 'inspectionId' });
  }
  if (!isNonEmptyString(input.itemId)) {
    throw new SubmitResultError('INVALID_ARGUMENT', 'itemId is required', { field: 'itemId' });
  }
  if (!isNonEmptyString(input.operatorId)) {
    throw new SubmitResultError('INVALID_ARGUMENT', 'operatorId is required', { field: 'operatorId' });
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    throw new SubmitResultError('INVALID_ARGUMENT', 'idempotencyKey is required', { field: 'idempotencyKey' });
  }
  if (typeof input.status !== 'string' || !STATUS_SET.has(input.status)) {
    throw new SubmitResultError('INVALID_ARGUMENT', 'status must be PASS | FAIL | REWORK', { field: 'status' });
  }

  let measuredValue: number | null = null;
  if (input.measuredValue !== undefined && input.measuredValue !== null) {
    if (typeof input.measuredValue !== 'number' || !Number.isFinite(input.measuredValue)) {
      throw new SubmitResultError('INVALID_ARGUMENT', 'measuredValue must be a finite number', {
        field: 'measuredValue',
      });
    }
    measuredValue = input.measuredValue;
  }

  let remark: string | null = null;
  if (input.remark !== undefined && input.remark !== null) {
    if (typeof input.remark !== 'string') {
      throw new SubmitResultError('INVALID_ARGUMENT', 'remark must be a string', { field: 'remark' });
    }
    remark = input.remark;
  }

  return {
    inspectionId: input.inspectionId.trim(),
    itemId: input.itemId.trim(),
    status: input.status as InspectionResultStatus,
    measuredValue,
    remark,
    operatorId: input.operatorId.trim(),
    idempotencyKey: input.idempotencyKey.trim(),
  };
}

function sameSubmission(existing: SubmitResultRecord, input: SubmitResultInput): boolean {
  return (
    existing.inspectionId === input.inspectionId &&
    existing.itemId === input.itemId &&
    existing.status === input.status &&
    existing.measuredValue === input.measuredValue &&
    existing.remark === input.remark &&
    existing.operatorId === input.operatorId
  );
}

const defaultClock: Clock = { now: () => new Date() };
const defaultIdGenerator: IdGenerator = { next: () => randomUUID() };

export async function submitResult(raw: unknown, deps: SubmitResultDeps): Promise<SubmitResultResponse> {
  const input = assertValidInput(raw);
  const clock = deps.clock ?? defaultClock;
  const idGenerator = deps.idGenerator ?? defaultIdGenerator;
  const { repo } = deps;

  const existing = await repo.findByIdempotencyKey(input.idempotencyKey);
  if (existing) {
    if (!sameSubmission(existing, input)) {
      throw new SubmitResultError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey already used with different payload',
        { idempotencyKey: input.idempotencyKey, resultId: existing.resultId },
      );
    }
    return { code: 'OK', data: existing, idempotentReplay: true };
  }

  const inspectionOk = await repo.inspectionExists(input.inspectionId);
  if (!inspectionOk) {
    throw new SubmitResultError('INSPECTION_NOT_FOUND', 'inspection not found', {
      inspectionId: input.inspectionId,
    });
  }

  const itemOk = await repo.itemExists(input.inspectionId, input.itemId);
  if (!itemOk) {
    throw new SubmitResultError('ITEM_NOT_FOUND', 'inspection item not found', {
      inspectionId: input.inspectionId,
      itemId: input.itemId,
    });
  }

  const record: SubmitResultRecord = {
    resultId: idGenerator.next(),
    inspectionId: input.inspectionId,
    itemId: input.itemId,
    status: input.status,
    measuredValue: input.measuredValue ?? null,
    remark: input.remark ?? null,
    operatorId: input.operatorId,
    idempotencyKey: input.idempotencyKey,
    submittedAt: clock.now().toISOString(),
  };

  const saved = await repo.insertResult(record);
  return { code: 'OK', data: saved, idempotentReplay: false };
}

export default submitResult;
