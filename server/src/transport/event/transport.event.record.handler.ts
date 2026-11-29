/**
 * transport.event.record — 事件登记（handler：校验 + 编排 + 内存 repo）。
 * 模块 M-transport / 域 transport。
 * 契约：urn:mrpmes:transport412:transport.event.record.{request,response}（u21-transport.design.1，只读冻结）。
 *
 * 分层约定（同文件内三段，职责不混）：
 *   1) 解析/校验层：parseTransportEventRecordRequest —— 全量字段校验 + 未知字段拒绝 + 规范化；
 *   2) 编排层：TransportEventRecordHandler.handle —— 业务规则 + 幂等 + 组装响应；
 *   3) 数据访问层：TransportEventRecordStore / createInMemoryTransportEventRecordStore。
 */
import { randomUUID } from 'node:crypto';

export const TRANSPORT_EVENT_RECORD_SCHEMA_VERSION = 'u21-transport.design.1' as const;
export type TransportSchemaVersion = typeof TRANSPORT_EVENT_RECORD_SCHEMA_VERSION;

/* ------------------------------------------------------------------ errors */

export type TransportEventRecordErrorCode =
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'DUPLICATE_SOURCE_EVENT'
  | 'TOO_MANY_LINES'
  | 'LINE_DUPLICATE_KEY';

export class TransportEventRecordError extends Error {
  readonly code: TransportEventRecordErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: TransportEventRecordErrorCode,
    message: string,
    status = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TransportEventRecordError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function invalid(message: string, details?: Record<string, unknown>): TransportEventRecordError {
  return new TransportEventRecordError('INVALID_REQUEST', message, 400, details);
}

/* ---------------------------------------------------------------- contract */

export type TransportEventKind =
  | 'arrive'
  | 'load'
  | 'unload'
  | 'handover'
  | 'receipt'
  | 'depart'
  | 'reconcile';

export type QuantityKind =
  | 'load'
  | 'unload'
  | 'handover'
  | 'accepted_good'
  | 'accepted_damaged'
  | 'refused'
  | 'shortage';

export type ActorRole = 'driver' | 'warehouse' | 'customer' | 'carrier' | 'observer';

export const TRANSPORT_EVENT_KINDS: readonly TransportEventKind[] = [
  'arrive',
  'load',
  'unload',
  'handover',
  'receipt',
  'depart',
  'reconcile',
];

export const QUANTITY_KINDS: readonly QuantityKind[] = [
  'load',
  'unload',
  'handover',
  'accepted_good',
  'accepted_damaged',
  'refused',
  'shortage',
];

export const ACTOR_ROLES: readonly ActorRole[] = ['driver', 'warehouse', 'customer', 'carrier', 'observer'];

export interface DocumentRef {
  readonly documentId: string;
  readonly documentType: string;
  readonly revision: string | null;
}

export type EventTime =
  | { readonly state: 'known'; readonly occurredAt: string }
  | { readonly state: 'unknown'; readonly reason: string };

export interface TransportEventLine {
  readonly sourceLineKey: string;
  readonly legAllocationId: string | null;
  readonly consignmentLineId: string | null;
  readonly uomId: string;
  readonly quantityKind: QuantityKind;
  readonly quantity: string;
  readonly measuredKg: string | null;
  readonly weightEvidence: DocumentRef | null;
  readonly predecessorLineId: string | null;
  readonly predecessorKind: QuantityKind | null;
  readonly reasonCode: string | null;
}

export interface TransportEventRecordRequest {
  readonly schemaVersion: TransportSchemaVersion;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly sourceContext: DocumentRef;
  readonly tripId: string;
  readonly routeRevisionId: string;
  readonly stopId: string;
  readonly kind: TransportEventKind;
  readonly sourceNamespace: string;
  readonly sourceEventKey: string;
  readonly sourceDocument: DocumentRef;
  readonly time: EventTime;
  readonly actorRole: ActorRole;
  readonly signerEvidence: DocumentRef | null;
  readonly previousEventId: string | null;
  readonly lines: readonly TransportEventLine[];
}

export interface TransportEventLineMapping {
  readonly sourceLineKey: string;
  readonly eventLineId: string;
}

export interface TransportEventRecordResponse {
  readonly schemaVersion: TransportSchemaVersion;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: {
    readonly eventId: string;
    readonly eventLineMappings: readonly TransportEventLineMapping[];
    readonly interpretation: 'unadmitted';
    readonly inventoryEffect: 'none';
  };
}

/* ------------------------------------------------------- validation atoms */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const QUANTITY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;

const MAX_LINES = 500;
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

interface StringRule {
  readonly min?: number;
  readonly max?: number;
  readonly pattern?: RegExp;
  readonly format?: 'date' | 'date-time';
}

function isValidCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const parts = value.split('-').map((part) => Number(part));
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (year === undefined || month === undefined || day === undefined) {
    return false;
  }
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
  );
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path}.${key} is not an allowed property`, { property: key, path });
    }
  }
}

function assertString(value: unknown, label: string, rule: StringRule = {}): string {
  if (typeof value !== 'string') {
    throw invalid(`${label} must be a string`);
  }
  if (rule.min !== undefined && value.length < rule.min) {
    throw invalid(`${label} must be at least ${rule.min} character(s) long`);
  }
  if (rule.max !== undefined && value.length > rule.max) {
    throw invalid(`${label} must be at most ${rule.max} character(s) long`);
  }
  if (rule.pattern !== undefined && !rule.pattern.test(value)) {
    throw invalid(`${label} does not match the required pattern`);
  }
  if (rule.format === 'date' && !isValidCalendarDate(value)) {
    throw invalid(`${label} must be a valid calendar date (YYYY-MM-DD)`);
  }
  if (rule.format === 'date-time' && Number.isNaN(Date.parse(value))) {
    throw invalid(`${label} must be a valid RFC 3339 date-time`);
  }
  return value;
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  rule: StringRule = {},
): string {
  return assertString(obj[key], `${path}.${key}`, rule);
}

function readNullableString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  rule: StringRule = {},
): string | null {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    return null;
  }
  return assertString(raw, `${path}.${key}`, rule);
}

function readEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const raw = obj[key];
  const label = `${path}.${key}`;
  if (typeof raw !== 'string') {
    throw invalid(`${label} must be a string`);
  }
  if (!(allowed as readonly string[]).includes(raw)) {
    throw invalid(`${label} must be one of: ${allowed.join(', ')}`);
  }
  return raw as T;
}

const DOCUMENT_REF_KEYS = ['documentId', 'documentType', 'revision'] as const;

function parseDocumentRef(value: unknown, path: string): DocumentRef {
  const obj = requireObject(value, path);
  rejectUnknownKeys(obj, DOCUMENT_REF_KEYS, path);
  return {
    documentId: readString(obj, 'documentId', path, { min: 1, max: 256 }),
    documentType: readString(obj, 'documentType', path, { min: 1, max: 128 }),
    revision: readNullableString(obj, 'revision', path, { min: 1, max: 64 }),
  };
}

function parseNullableDocumentRef(value: unknown, path: string): DocumentRef | null {
  if (value === undefined || value === null) {
    return null;
  }
  return parseDocumentRef(value, path);
}

function parseEventTime(value: unknown, path: string): EventTime {
  const obj = requireObject(value, path);
  const state = obj.state;
  if (state === 'known') {
    rejectUnknownKeys(obj, ['state', 'occurredAt'], path);
    return {
      state: 'known',
      occurredAt: readString(obj, 'occurredAt', path, { pattern: DATE_TIME_RE, format: 'date-time' }),
    };
  }
  if (state === 'unknown') {
    rejectUnknownKeys(obj, ['state', 'reason'], path);
    return { state: 'unknown', reason: readString(obj, 'reason', path, { min: 1, max: 2000 }) };
  }
  throw invalid(`${path}.state must be "known" or "unknown"`);
}

const LINE_KEYS = [
  'sourceLineKey',
  'legAllocationId',
  'consignmentLineId',
  'uomId',
  'quantityKind',
  'quantity',
  'measuredKg',
  'weightEvidence',
  'predecessorLineId',
  'predecessorKind',
  'reasonCode',
] as const;

function parseLine(value: unknown, path: string): TransportEventLine {
  const obj = requireObject(value, path);
  rejectUnknownKeys(obj, LINE_KEYS, path);

  const predecessorLineId = readNullableString(obj, 'predecessorLineId', path, { pattern: UUID_RE });
  const predecessorKind =
    obj.predecessorKind === undefined || obj.predecessorKind === null
      ? null
      : readEnum(obj, 'predecessorKind', path, QUANTITY_KINDS);

  if ((predecessorLineId === null) !== (predecessorKind === null)) {
    throw invalid(`${path}: predecessorLineId and predecessorKind must be provided together`);
  }

  return {
    sourceLineKey: readString(obj, 'sourceLineKey', path, { min: 1, max: 128 }),
    legAllocationId: readNullableString(obj, 'legAllocationId', path, { pattern: UUID_RE }),
    consignmentLineId: readNullableString(obj, 'consignmentLineId', path, { pattern: UUID_RE }),
    uomId: readString(obj, 'uomId', path, { pattern: UUID_RE }),
    quantityKind: readEnum(obj, 'quantityKind', path, QUANTITY_KINDS),
    quantity: readString(obj, 'quantity', path, { pattern: QUANTITY_RE }),
    measuredKg: readNullableString(obj, 'measuredKg', path, { pattern: QUANTITY_RE }),
    weightEvidence: parseNullableDocumentRef(obj.weightEvidence, `${path}.weightEvidence`),
    predecessorLineId,
    predecessorKind,
    reasonCode: readNullableString(obj, 'reasonCode', path, { min: 1, max: 64 }),
  };
}

function parseLines(value: unknown, path: string): readonly TransportEventLine[] {
  if (!Array.isArray(value)) {
    throw invalid(`${path} must be an array`);
  }
  if (value.length > MAX_LINES) {
    throw new TransportEventRecordError(
      'TOO_MANY_LINES',
      `${path} must contain at most ${MAX_LINES} line(s)`,
      400,
      { size: value.length },
    );
  }
  const seen = new Set<string>();
  const lines: TransportEventLine[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const linePath = `${path}[${index}]`;
    const line = parseLine(value[index], linePath);
    if (seen.has(line.sourceLineKey)) {
      throw new TransportEventRecordError(
        'LINE_DUPLICATE_KEY',
        `${linePath}.sourceLineKey duplicates "${line.sourceLineKey}"`,
        400,
        { sourceLineKey: line.sourceLineKey },
      );
    }
    seen.add(line.sourceLineKey);
    lines.push(line);
  }
  return lines;
}

const REQUEST_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'sourceContext',
  'tripId',
  'routeRevisionId',
  'stopId',
  'kind',
  'sourceNamespace',
  'sourceEventKey',
  'sourceDocument',
  'time',
  'actorRole',
  'signerEvidence',
  'previousEventId',
  'lines',
] as const;

/** 全量解析 + 校验，返回规范化请求（幂等指纹以此为准）。 */
export function parseTransportEventRecordRequest(raw: unknown): TransportEventRecordRequest {
  const obj = requireObject(raw, '$');
  rejectUnknownKeys(obj, REQUEST_KEYS, '$');

  if (obj.schemaVersion !== TRANSPORT_EVENT_RECORD_SCHEMA_VERSION) {
    throw new TransportEventRecordError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `$.schemaVersion must equal "${TRANSPORT_EVENT_RECORD_SCHEMA_VERSION}"`,
      400,
      { received: typeof obj.schemaVersion === 'string' ? obj.schemaVersion : typeof obj.schemaVersion },
    );
  }

  const rawIdempotencyKey = obj.idempotencyKey;
  if (typeof rawIdempotencyKey !== 'string' || rawIdempotencyKey.length === 0) {
    throw new TransportEventRecordError(
      'IDEMPOTENCY_KEY_REQUIRED',
      '$.idempotencyKey is required and must be a non-empty string',
      400,
    );
  }

  return {
    schemaVersion: TRANSPORT_EVENT_RECORD_SCHEMA_VERSION,
    idempotencyKey: assertString(rawIdempotencyKey, '$.idempotencyKey', { min: 1, max: 128 }),
    businessDate: readString(obj, 'businessDate', '$', { format: 'date' }),
    reason: readString(obj, 'reason', '$', { min: 1, max: 2000 }),
    sourceContext: parseDocumentRef(obj.sourceContext, '$.sourceContext'),
    tripId: readString(obj, 'tripId', '$', { pattern: UUID_RE }),
    routeRevisionId: readString(obj, 'routeRevisionId', '$', { pattern: UUID_RE }),
    stopId: readString(obj, 'stopId', '$', { pattern: UUID_RE }),
    kind: readEnum(obj, 'kind', '$', TRANSPORT_EVENT_KINDS),
    sourceNamespace: readString(obj, 'sourceNamespace', '$', { min: 1, max: 128 }),
    sourceEventKey: readString(obj, 'sourceEventKey', '$', { min: 1, max: 256 }),
    sourceDocument: parseDocumentRef(obj.sourceDocument, '$.sourceDocument'),
    time: parseEventTime(obj.time, '$.time'),
    actorRole: readEnum(obj, 'actorRole', '$', ACTOR_ROLES),
    signerEvidence: parseNullableDocumentRef(obj.signerEvidence, '$.signerEvidence'),
    previousEventId: readNullableString(obj, 'previousEventId', '$', { pattern: UUID_RE }),
    lines: parseLines(obj.lines, '$.lines'),
  };
}

/* --------------------------------------------------------- business rules */

/** null = 该事件种类不允许携带行。 */
const KIND_QUANTITY_MATRIX: Record<TransportEventKind, readonly QuantityKind[] | null> = {
  arrive: null,
  depart: null,
  reconcile: null,
  load: ['load'],
  unload: ['unload', 'shortage'],
  handover: ['handover'],
  receipt: ['accepted_good', 'accepted_damaged', 'refused', 'shortage'],
};

function assertKindRules(request: TransportEventRecordRequest): void {
  const allowed: readonly QuantityKind[] | null = KIND_QUANTITY_MATRIX[request.kind];
  if (allowed === null) {
    if (request.lines.length > 0) {
      throw invalid(`$.lines must be empty for event kind "${request.kind}"`, { kind: request.kind });
    }
    return;
  }
  if (request.lines.length === 0) {
    throw invalid(`$.lines must contain at least one line for event kind "${request.kind}"`, {
      kind: request.kind,
    });
  }
  request.lines.forEach((line, index) => {
    if (!allowed.includes(line.quantityKind)) {
      throw invalid(
        `$.lines[${index}].quantityKind "${line.quantityKind}" is not allowed for event kind "${request.kind}"`,
        { kind: request.kind, quantityKind: line.quantityKind, index },
      );
    }
  });
}

function assertTemporalRules(request: TransportEventRecordRequest, now: Date): void {
  if (request.time.state !== 'known') {
    return;
  }
  const occurredMs = Date.parse(request.time.occurredAt);
  if (occurredMs > now.getTime() + FUTURE_TOLERANCE_MS) {
    throw invalid('$.time.occurredAt cannot be more than 5 minutes in the future', {
      occurredAt: request.time.occurredAt,
      now: now.toISOString(),
    });
  }
}

/* ----------------------------------------------------------- repo (data) */

export interface RecordedTransportEvent {
  readonly idempotencyKey: string;
  readonly sourceNamespace: string;
  readonly sourceEventKey: string;
  readonly fingerprint: string;
  readonly response: TransportEventRecordResponse;
  readonly savedAt: string;
}

export interface TransportEventRecordStore {
  findByIdempotencyKey(idempotencyKey: string): Promise<RecordedTransportEvent | undefined>;
  findBySourceKey(sourceNamespace: string, sourceEventKey: string): Promise<RecordedTransportEvent | undefined>;
  save(record: RecordedTransportEvent): Promise<void>;
}

function sourceKeyIndex(sourceNamespace: string, sourceEventKey: string): string {
  return `${sourceNamespace}\u0000${sourceEventKey}`;
}

export function createInMemoryTransportEventRecordStore(): TransportEventRecordStore {
  const byIdempotencyKey = new Map<string, RecordedTransportEvent>();
  const bySourceKey = new Map<string, RecordedTransportEvent>();
  return {
    async findByIdempotencyKey(idempotencyKey: string): Promise<RecordedTransportEvent | undefined> {
      return byIdempotencyKey.get(idempotencyKey);
    },
    async findBySourceKey(sourceNamespace: string, sourceEventKey: string): Promise<RecordedTransportEvent | undefined> {
      return bySourceKey.get(sourceKeyIndex(sourceNamespace, sourceEventKey));
    },
    async save(record: RecordedTransportEvent): Promise<void> {
      byIdempotencyKey.set(record.idempotencyKey, record);
      bySourceKey.set(sourceKeyIndex(record.sourceNamespace, record.sourceEventKey), record);
    },
  };
}

/* ------------------------------------------------------------- utilities */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return typeof encoded === 'string' ? encoded : 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${parts.join(',')}}`;
}

function cloneResponse(response: TransportEventRecordResponse): TransportEventRecordResponse {
  return {
    schemaVersion: response.schemaVersion,
    receiptId: response.receiptId,
    snapshotId: response.snapshotId,
    completedAt: response.completedAt,
    replayed: false,
    result: {
      eventId: response.result.eventId,
      eventLineMappings: response.result.eventLineMappings.map((mapping) => ({
        sourceLineKey: mapping.sourceLineKey,
        eventLineId: mapping.eventLineId,
      })),
      interpretation: 'unadmitted',
      inventoryEffect: 'none',
    },
  };
}

/* -------------------------------------------------------------- handler */

export interface TransportEventRecordDeps {
  readonly now: () => Date;
  readonly newId: () => string;
  readonly store: TransportEventRecordStore;
}

export interface TransportEventRecordOverrides {
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly store?: TransportEventRecordStore;
}

export class TransportEventRecordHandler {
  private readonly deps: TransportEventRecordDeps;

  constructor(deps: TransportEventRecordDeps) {
    this.deps = deps;
  }

  async handle(raw: unknown): Promise<TransportEventRecordResponse> {
    // 1) 入参校验
    const request = parseTransportEventRecordRequest(raw);
    const now = this.deps.now();
    assertTemporalRules(request, now);
    assertKindRules(request);

    // 2) 幂等：同 key 同载荷 → 原样回放（契约 replayed 恒为 false，回放返回原始回执）
    const fingerprint = stableStringify(request);
    const existing = await this.deps.store.findByIdempotencyKey(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new TransportEventRecordError(
          'IDEMPOTENCY_KEY_CONFLICT',
          `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
          409,
          { idempotencyKey: request.idempotencyKey, receiptId: existing.response.receiptId },
        );
      }
      return cloneResponse(existing.response);
    }

    // 3) 源事件去重（同一命名空间 + 源事件键只能登记一次）
    const duplicateSource = await this.deps.store.findBySourceKey(
      request.sourceNamespace,
      request.sourceEventKey,
    );
    if (duplicateSource !== undefined) {
      throw new TransportEventRecordError(
        'DUPLICATE_SOURCE_EVENT',
        `source event "${request.sourceNamespace}/${request.sourceEventKey}" has already been recorded`,
        409,
        {
          sourceNamespace: request.sourceNamespace,
          sourceEventKey: request.sourceEventKey,
          eventId: duplicateSource.response.result.eventId,
        },
      );
    }

    // 4) 组装回执并落库
    const completedAt = now.toISOString();
    const response: TransportEventRecordResponse = {
      schemaVersion: TRANSPORT_EVENT_RECORD_SCHEMA_VERSION,
      receiptId: this.deps.newId(),
      snapshotId: this.deps.newId(),
      completedAt,
      replayed: false,
      result: {
        eventId: this.deps.newId(),
        eventLineMappings: request.lines.map((line) => ({
          sourceLineKey: line.sourceLineKey,
          eventLineId: this.deps.newId(),
        })),
        interpretation: 'unadmitted',
        inventoryEffect: 'none',
      },
    };

    await this.deps.store.save({
      idempotencyKey: request.idempotencyKey,
      sourceNamespace: request.sourceNamespace,
      sourceEventKey: request.sourceEventKey,
      fingerprint,
      response: cloneResponse(response),
      savedAt: completedAt,
    });

    return response;
  }
}

export function createTransportEventRecordHandler(
  overrides: TransportEventRecordOverrides = {},
): TransportEventRecordHandler {
  return new TransportEventRecordHandler({
    now: overrides.now ?? (() => new Date()),
    newId: overrides.newId ?? (() => randomUUID()),
    store: overrides.store ?? createInMemoryTransportEventRecordStore(),
  });
}
