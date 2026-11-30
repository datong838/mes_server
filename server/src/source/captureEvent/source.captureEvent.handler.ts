import { randomUUID } from 'node:crypto';

export type CaptureEventSourceType = 'web' | 'mobile' | 'api' | 'import';

export interface CaptureEventRequest {
  tenantId: string;
  sourceType: CaptureEventSourceType;
  sourceId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: string;
  idempotencyKey: string;
}

export interface CaptureEventResponse {
  eventId: string;
  tenantId: string;
  sourceType: CaptureEventSourceType;
  sourceId: string;
  eventType: string;
  occurredAt: string;
  capturedAt: string;
  idempotencyKey: string;
  duplicate: boolean;
}

export type CaptureEventErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_SOURCE_TYPE'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_PAYLOAD'
  | 'INTERNAL_ERROR';

export interface CaptureEventError {
  code: CaptureEventErrorCode;
  message: string;
  field?: string;
}

export type CaptureEventResult =
  | { ok: true; value: CaptureEventResponse }
  | { ok: false; error: CaptureEventError };

export interface CaptureEventRecord {
  eventId: string;
  tenantId: string;
  sourceType: CaptureEventSourceType;
  sourceId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: string;
  capturedAt: string;
  idempotencyKey: string;
}

export interface CaptureEventRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CaptureEventRecord | null>;
  insert(record: CaptureEventRecord): Promise<CaptureEventRecord>;
}

export class InMemoryCaptureEventRepo implements CaptureEventRepo {
  private readonly byKey = new Map<string, CaptureEventRecord>();

  private static key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<CaptureEventRecord | null> {
    return this.byKey.get(InMemoryCaptureEventRepo.key(tenantId, idempotencyKey)) ?? null;
  }

  async insert(record: CaptureEventRecord): Promise<CaptureEventRecord> {
    const k = InMemoryCaptureEventRepo.key(record.tenantId, record.idempotencyKey);
    const existing = this.byKey.get(k);
    if (existing) {
      return existing;
    }
    this.byKey.set(k, record);
    return record;
  }
}

const SOURCE_TYPES: readonly CaptureEventSourceType[] = ['web', 'mobile', 'api', 'import'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidIsoTimestamp(v: unknown): v is string {
  if (typeof v !== 'string' || v.trim().length === 0) return false;
  const t = Date.parse(v);
  return Number.isFinite(t);
}

function fail(code: CaptureEventErrorCode, message: string, field?: string): CaptureEventResult {
  const error: CaptureEventError = field ? { code, message, field } : { code, message };
  return { ok: false, error };
}

export function validateCaptureEventRequest(input: unknown): CaptureEventResult | { ok: true; value: CaptureEventRequest } {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be a plain object');
  }
  const required: Array<keyof CaptureEventRequest> = [
    'tenantId',
    'sourceType',
    'sourceId',
    'eventType',
    'payload',
    'occurredAt',
    'idempotencyKey',
  ];
  for (const field of required) {
    if (!(field in input) || input[field] === undefined || input[field] === null) {
      return fail('MISSING_FIELD', `missing required field: ${field}`, field);
    }
  }
  if (!isNonEmptyString(input.tenantId)) {
    return fail('INVALID_ARGUMENT', 'tenantId must be a non-empty string', 'tenantId');
  }
  if (!isNonEmptyString(input.sourceType) || !SOURCE_TYPES.includes(input.sourceType as CaptureEventSourceType)) {
    return fail('INVALID_SOURCE_TYPE', `sourceType must be one of: ${SOURCE_TYPES.join(', ')}`, 'sourceType');
  }
  if (!isNonEmptyString(input.sourceId)) {
    return fail('INVALID_ARGUMENT', 'sourceId must be a non-empty string', 'sourceId');
  }
  if (!isNonEmptyString(input.eventType)) {
    return fail('INVALID_ARGUMENT', 'eventType must be a non-empty string', 'eventType');
  }
  if (!isPlainObject(input.payload)) {
    return fail('INVALID_PAYLOAD', 'payload must be a plain object', 'payload');
  }
  if (!isValidIsoTimestamp(input.occurredAt)) {
    return fail('INVALID_TIMESTAMP', 'occurredAt must be a valid ISO timestamp', 'occurredAt');
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string', 'idempotencyKey');
  }
  return {
    ok: true,
    value: {
      tenantId: input.tenantId,
      sourceType: input.sourceType as CaptureEventSourceType,
      sourceId: input.sourceId,
      eventType: input.eventType,
      payload: input.payload,
      occurredAt: input.occurredAt,
      idempotencyKey: input.idempotencyKey,
    },
  };
}

export interface CaptureEventDeps {
  repo: CaptureEventRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function captureEvent(
  input: unknown,
  deps: CaptureEventDeps,
): Promise<CaptureEventResult> {
  const validated = validateCaptureEventRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value as CaptureEventRequest;   // 校验器返回联合，这里按请求形态使用
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  try {
    const existing = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (existing) {
      return {
        ok: true,
        value: {
          eventId: existing.eventId,
          tenantId: existing.tenantId,
          sourceType: existing.sourceType,
          sourceId: existing.sourceId,
          eventType: existing.eventType,
          occurredAt: existing.occurredAt,
          capturedAt: existing.capturedAt,
          idempotencyKey: existing.idempotencyKey,
          duplicate: true,
        },
      };
    }

    const record: CaptureEventRecord = {
      eventId: newId(),
      tenantId: req.tenantId,
      sourceType: req.sourceType,
      sourceId: req.sourceId,
      eventType: req.eventType,
      payload: req.payload,
      occurredAt: req.occurredAt,
      capturedAt: now().toISOString(),
      idempotencyKey: req.idempotencyKey,
    };

    const stored = await deps.repo.insert(record);
    const duplicate = stored.eventId !== record.eventId;
    return {
      ok: true,
      value: {
        eventId: stored.eventId,
        tenantId: stored.tenantId,
        sourceType: stored.sourceType,
        sourceId: stored.sourceId,
        eventType: stored.eventType,
        occurredAt: stored.occurredAt,
        capturedAt: stored.capturedAt,
        idempotencyKey: stored.idempotencyKey,
        duplicate,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}

export interface CaptureEventHandler {
  handle(input: unknown): Promise<CaptureEventResult>;
}

export function createCaptureEventHandler(deps: CaptureEventDeps): CaptureEventHandler {
  return {
    handle(input: unknown): Promise<CaptureEventResult> {
      return captureEvent(input, deps);
    },
  };
}
