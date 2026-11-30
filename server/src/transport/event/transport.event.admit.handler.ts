import { randomUUID } from 'node:crypto';

export type TransportEventKind =
  | 'pickup'
  | 'delivery'
  | 'transfer'
  | 'exception';

const EVENT_KINDS: readonly TransportEventKind[] = [
  'pickup',
  'delivery',
  'transfer',
  'exception',
];

export interface TransportEventAdmitRequest {
  tenantId: string;
  shipmentId: string;
  eventKind: TransportEventKind;
  occurredAt: string;
  locationCode?: string;
  payload?: Record<string, unknown>;
  idempotencyKey: string;
}

export interface TransportEventAdmitResult {
  eventId: string;
  shipmentId: string;
  eventKind: TransportEventKind;
  occurredAt: string;
  admittedAt: string;
  duplicate: boolean;
}

export type TransportErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_EVENT_KIND'
  | 'INVALID_TIMESTAMP'
  | 'CONFLICT_IDEMPOTENCY';

export interface TransportError {
  code: TransportErrorCode;
  message: string;
  field?: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: TransportError };

export interface TransportEventRecord {
  eventId: string;
  tenantId: string;
  shipmentId: string;
  eventKind: TransportEventKind;
  occurredAt: string;
  admittedAt: string;
  locationCode: string | null;
  payload: Record<string, unknown> | null;
  idempotencyKey: string;
}

export interface TransportEventRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<TransportEventRecord | null>;
  insert(record: TransportEventRecord): Promise<void>;
}

export interface TransportEventAdmitDeps {
  repo: TransportEventRepo;
  newId?: () => string;
  now?: () => Date;
}

export function isTransportError<T>(v: T | TransportError): v is TransportError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string' &&
    !('ok' in (v as Record<string, unknown>))
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isEventKind(v: unknown): v is TransportEventKind {
  return typeof v === 'string' && (EVENT_KINDS as readonly string[]).includes(v);
}

function isValidTimestamp(v: unknown): v is string {
  if (typeof v !== 'string' || v.trim().length === 0) {
    return false;
  }
  const t = Date.parse(v);
  return Number.isFinite(t);
}

function validate(
  input: TransportEventAdmitRequest,
): TransportEventAdmitRequest | TransportError {
  if (input == null || typeof input !== 'object') {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'request body must be an object',
    };
  }
  if (!isNonEmptyString(input.tenantId)) {
    return { code: 'MISSING_FIELD', message: 'tenantId is required', field: 'tenantId' };
  }
  if (!isNonEmptyString(input.shipmentId)) {
    return {
      code: 'MISSING_FIELD',
      message: 'shipmentId is required',
      field: 'shipmentId',
    };
  }
  if (!isEventKind(input.eventKind)) {
    return {
      code: 'INVALID_EVENT_KIND',
      message: `eventKind must be one of ${EVENT_KINDS.join(', ')}`,
      field: 'eventKind',
    };
  }
  if (!isValidTimestamp(input.occurredAt)) {
    return {
      code: 'INVALID_TIMESTAMP',
      message: 'occurredAt must be a valid ISO timestamp',
      field: 'occurredAt',
    };
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return {
      code: 'MISSING_FIELD',
      message: 'idempotencyKey is required',
      field: 'idempotencyKey',
    };
  }
  if (input.locationCode != null && typeof input.locationCode !== 'string') {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'locationCode must be a string',
      field: 'locationCode',
    };
  }
  if (input.payload != null && typeof input.payload !== 'object') {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'payload must be an object',
      field: 'payload',
    };
  }
  return input;
}

export function createTransportEventAdmitHandler(deps: TransportEventAdmitDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function admitTransportEvent(
    input: TransportEventAdmitRequest,
  ): Promise<HandlerResult<TransportEventAdmitResult>> {
    const validated = validate(input);
    if (isTransportError(validated)) {
      return { ok: false, error: validated };
    }

    const existing = await deps.repo.findByIdempotencyKey(
      validated.tenantId,
      validated.idempotencyKey,
    );
    if (existing) {
      return {
        ok: true,
        data: {
          eventId: existing.eventId,
          shipmentId: existing.shipmentId,
          eventKind: existing.eventKind,
          occurredAt: existing.occurredAt,
          admittedAt: existing.admittedAt,
          duplicate: true,
        },
      };
    }

    const admittedAt = now().toISOString();
    const record: TransportEventRecord = {
      eventId: newId(),
      tenantId: validated.tenantId,
      shipmentId: validated.shipmentId,
      eventKind: validated.eventKind,
      occurredAt: validated.occurredAt,
      admittedAt,
      locationCode: validated.locationCode ?? null,
      payload: validated.payload ?? null,
      idempotencyKey: validated.idempotencyKey,
    };

    await deps.repo.insert(record);

    return {
      ok: true,
      data: {
        eventId: record.eventId,
        shipmentId: record.shipmentId,
        eventKind: record.eventKind,
        occurredAt: record.occurredAt,
        admittedAt: record.admittedAt,
        duplicate: false,
      },
    };
  };
}

export function createInMemoryTransportEventRepo(): TransportEventRepo {
  const store = new Map<string, TransportEventRecord>();
  const keyOf = (tenantId: string, idempotencyKey: string): string =>
    `${tenantId}::${idempotencyKey}`;
  return {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return store.get(keyOf(tenantId, idempotencyKey)) ?? null;
    },
    async insert(record) {
      store.set(keyOf(record.tenantId, record.idempotencyKey), record);
    },
  };
}
