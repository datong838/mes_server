import { createHash, randomUUID } from 'node:crypto';

/** Command code honoured by this handler (frozen contract). */
export const COMMAND_CODE = 'quality.samplingCollection.record' as const;
/** Frozen request schema version. */
export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;
/** Frozen result kind of the emitted receipt. */
export const RESULT_KIND = 'sampling_collection_recorded' as const;

export type ErrorCode = 'INVALID_REQUEST' | 'VALIDATION_FAILED' | 'IDEMPOTENCY_CONFLICT';

/** Typed command error carrying a stable error code and a JSON-path detail. */
export class CommandError extends Error {
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, CommandError.prototype);
  }
}

export function isCommandError(error: unknown): error is CommandError {
  return error instanceof CommandError;
}

/** Maps any thrown value to a contract-level error code. */
export function toErrorCode(error: unknown): ErrorCode {
  return isCommandError(error) ? error.code : 'INVALID_REQUEST';
}

/* ------------------------------------------------------------------ */
/* Contract types (mirror the frozen request / response schemas)       */
/* ------------------------------------------------------------------ */

export interface InspectionRef {
  id: string;
  expectedVersion: string;
}

export interface SamplingRequirement {
  criterionSourceId: string;
  methodBindingId: string;
  samplePieceKeys: string[];
}

export interface SamplePiece {
  clientPieceKey: string;
  sampleCode: string;
  collectedAt?: string | undefined;
  collectedById?: string | undefined;
  handlingPolicyRevisionId?: string | undefined;
}

export interface RecordPayload {
  inspection: InspectionRef;
  planRevisionId?: string | undefined;
  sourceInputRevisionId?: string | undefined;
  sourceSystem?: string | undefined;
  sourceKey?: string | undefined;
  collectedAt?: string | undefined;
  actualCollectorId?: string | undefined;
  requirements: SamplingRequirement[];
  pieces: SamplePiece[];
}

export interface RecordRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: RecordPayload;
}

export type AffectedObjectType =
  | 'quality_sample_piece_control'
  | 'quality_sampling_collection_control'
  | 'quality_measurement_attempt_control'
  | 'approval_command_binding';

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface CommandReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: typeof RESULT_KIND;
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CollectionResult {
  collectionId: string;
  controlId: string;
  version: '1';
  status: 'active';
}

export interface RecordResult {
  collection: CollectionResult;
  originInputRevisionId: string;
}

export interface RecordResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: RecordResult;
}

/* ------------------------------------------------------------------ */
/* Primitive guards                                                    */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const POSITIVE_BIGINT_RE = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;

const REQUEST_KEYS: readonly string[] = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'];
const PAYLOAD_KEYS: readonly string[] = [
  'inspection',
  'planRevisionId',
  'sourceInputRevisionId',
  'sourceSystem',
  'sourceKey',
  'collectedAt',
  'actualCollectorId',
  'requirements',
  'pieces',
];
const INSPECTION_KEYS: readonly string[] = ['id', 'expectedVersion'];
const REQUIREMENT_KEYS: readonly string[] = ['criterionSourceId', 'methodBindingId', 'samplePieceKeys'];
const PIECE_KEYS: readonly string[] = [
  'clientPieceKey',
  'sampleCode',
  'collectedAt',
  'collectedById',
  'handlingPolicyRevisionId',
];

function asObject(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CommandError('VALIDATION_FAILED', `${path} must be an object`, { path });
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new CommandError('VALIDATION_FAILED', `${path}.${key} is not an allowed property`, {
        path: `${path}.${key}`,
      });
    }
  }
  return record;
}

function requireString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  min = 1,
  max = 128,
): string {
  const value = record[key];
  const at = `${path}.${key}`;
  if (typeof value !== 'string') {
    throw new CommandError('VALIDATION_FAILED', `${at} must be a string`, { path: at });
  }
  if (value.length < min || value.length > max) {
    throw new CommandError('VALIDATION_FAILED', `${at} length must be between ${min} and ${max}`, { path: at });
  }
  return value;
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  min = 1,
  max = 128,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  const at = `${path}.${key}`;
  if (typeof value !== 'string') {
    throw new CommandError('VALIDATION_FAILED', `${at} must be a string`, { path: at });
  }
  if (value.length < min || value.length > max) {
    throw new CommandError('VALIDATION_FAILED', `${at} length must be between ${min} and ${max}`, { path: at });
  }
  return value;
}

function assertUuid(value: string, path: string): string {
  if (!UUID_RE.test(value)) {
    throw new CommandError('VALIDATION_FAILED', `${path} must be a uuid`, { path });
  }
  return value;
}

function assertDateTime(value: string, path: string): string {
  if (!DATETIME_RE.test(value) || Number.isNaN(Date.parse(value))) {
    throw new CommandError('VALIDATION_FAILED', `${path} must be a microsecond UTC date-time`, { path });
  }
  return value;
}

function assertPositiveBigintString(value: string, path: string): string {
  if (!POSITIVE_BIGINT_RE.test(value)) {
    throw new CommandError('VALIDATION_FAILED', `${path} must be a positive BIGINT decimal string`, { path });
  }
  const parsed = BigInt(value);
  if (parsed <= 0n || parsed > BIGINT_MAX) {
    throw new CommandError('VALIDATION_FAILED', `${path} exceeds BIGINT range`, { path });
  }
  return value;
}

function isValidDateString(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function optionalUuid(record: Record<string, unknown>, key: string, path: string): string | undefined {
  const value = optionalString(record, key, path, 1, 64);
  return value === undefined ? undefined : assertUuid(value, `${path}.${key}`);
}

function optionalDateTime(record: Record<string, unknown>, key: string, path: string): string | undefined {
  const value = optionalString(record, key, path, 27, 27);
  return value === undefined ? undefined : assertDateTime(value, `${path}.${key}`);
}

function validateKeyList(raw: unknown, path: string): string[] {
  if (!Array.isArray(raw)) {
    throw new CommandError('VALIDATION_FAILED', `${path} must be an array`, { path });
  }
  if (raw.length < 1 || raw.length > 1000) {
    throw new CommandError('VALIDATION_FAILED', `${path} must contain between 1 and 1000 items`, { path });
  }
  const seen = new Set<string>();
  const keys: string[] = [];
  raw.forEach((item, index) => {
    const at = `${path}[${index}]`;
    if (typeof item !== 'string') {
      throw new CommandError('VALIDATION_FAILED', `${at} must be a string`, { path: at });
    }
    if (item.length < 1 || item.length > 128) {
      throw new CommandError('VALIDATION_FAILED', `${at} length must be between 1 and 128`, { path: at });
    }
    if (seen.has(item)) {
      throw new CommandError('VALIDATION_FAILED', `${at} duplicates a previous key`, { path: at });
    }
    seen.add(item);
    keys.push(item);
  });
  return keys;
}

function validateRequirements(raw: unknown): SamplingRequirement[] {
  const path = 'request.payload.requirements';
  if (!Array.isArray(raw)) {
    throw new CommandError('VALIDATION_FAILED', `${path} must be an array`, { path });
  }
  if (raw.length < 1 || raw.length > 1000) {
    throw new CommandError('VALIDATION_FAILED', `${path} must contain between 1 and 1000 items`, { path });
  }
  const seen = new Set<string>();
  const requirements: SamplingRequirement[] = [];
  raw.forEach((item, index) => {
    const at = `${path}[${index}]`;
    const record = asObject(item, at, REQUIREMENT_KEYS);
    const requirement: SamplingRequirement = {
      criterionSourceId: assertUuid(
        requireString(record, 'criterionSourceId', at, 1, 64),
        `${at}.criterionSourceId`,
      ),
      methodBindingId: assertUuid(requireString(record, 'methodBindingId', at, 1, 64), `${at}.methodBindingId`),
      samplePieceKeys: validateKeyList(record['samplePieceKeys'], `${at}.samplePieceKeys`),
    };
    const fingerprint = canonicalJson(requirement);
    if (seen.has(fingerprint)) {
      throw new CommandError('VALIDATION_FAILED', `${at} duplicates a previous requirement`, { path: at });
    }
    seen.add(fingerprint);
    requirements.push(requirement);
  });
  return requirements;
}

function validatePieces(raw: unknown): SamplePiece[] {
  const path = 'request.payload.pieces';
  if (!Array.isArray(raw)) {
    throw new CommandError('VALIDATION_FAILED', `${path} must be an array`, { path });
  }
  if (raw.length < 1 || raw.length > 1000) {
    throw new CommandError('VALIDATION_FAILED', `${path} must contain between 1 and 1000 items`, { path });
  }
  const seen = new Set<string>();
  const pieces: SamplePiece[] = [];
  raw.forEach((item, index) => {
    const at = `${path}[${index}]`;
    const record = asObject(item, at, PIECE_KEYS);
    const clientPieceKey = requireString(record, 'clientPieceKey', at, 1, 128);
    if (seen.has(clientPieceKey)) {
      throw new CommandError('VALIDATION_FAILED', `${at}.clientPieceKey duplicates a previous piece`, {
        path: `${at}.clientPieceKey`,
      });
    }
    seen.add(clientPieceKey);
    pieces.push({
      clientPieceKey,
      sampleCode: requireString(record, 'sampleCode', at, 1, 128),
      collectedAt: optionalDateTime(record, 'collectedAt', at),
      collectedById: optionalUuid(record, 'collectedById', at),
      handlingPolicyRevisionId: optionalUuid(record, 'handlingPolicyRevisionId', at),
    });
  });
  return pieces;
}

function validatePayload(raw: unknown): RecordPayload {
  const path = 'request.payload';
  const record = asObject(raw, path, PAYLOAD_KEYS);
  const inspectionRecord = asObject(record['inspection'], `${path}.inspection`, INSPECTION_KEYS);
  const inspection: InspectionRef = {
    id: assertUuid(requireString(inspectionRecord, 'id', `${path}.inspection`, 1, 64), `${path}.inspection.id`),
    expectedVersion: assertPositiveBigintString(
      requireString(inspectionRecord, 'expectedVersion', `${path}.inspection`, 1, 19),
      `${path}.inspection.expectedVersion`,
    ),
  };
  return {
    inspection,
    planRevisionId: optionalUuid(record, 'planRevisionId', path),
    sourceInputRevisionId: optionalUuid(record, 'sourceInputRevisionId', path),
    sourceSystem: optionalString(record, 'sourceSystem', path, 1, 128),
    sourceKey: optionalString(record, 'sourceKey', path, 1, 128),
    collectedAt: optionalDateTime(record, 'collectedAt', path),
    actualCollectorId: optionalUuid(record, 'actualCollectorId', path),
    requirements: validateRequirements(record['requirements']),
    pieces: validatePieces(record['pieces']),
  };
}

/** Validates an arbitrary payload against the frozen request schema. */
export function validateRecordRequest(raw: unknown): RecordRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new CommandError('INVALID_REQUEST', 'request must be a JSON object', { path: 'request' });
  }
  const root = asObject(raw, 'request', REQUEST_KEYS);
  if (root['schemaVersion'] !== SCHEMA_VERSION) {
    throw new CommandError('VALIDATION_FAILED', `request.schemaVersion must be "${SCHEMA_VERSION}"`, {
      path: 'schemaVersion',
    });
  }
  const idempotencyKey = requireString(root, 'idempotencyKey', 'request', 1, 128);
  const businessDate = requireString(root, 'businessDate', 'request', 10, 10);
  if (!isValidDateString(businessDate)) {
    throw new CommandError('VALIDATION_FAILED', 'request.businessDate must be a calendar date', {
      path: 'request.businessDate',
    });
  }
  const reason = requireString(root, 'reason', 'request', 1, 2000);
  const payload = validatePayload(root['payload']);
  return { schemaVersion: SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload };
}

/* ------------------------------------------------------------------ */
/* Deterministic serialisation helpers                                 */
/* ------------------------------------------------------------------ */

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function fingerprintOf(request: RecordRequest): string {
  return createHash('sha256').update(canonicalJson(request)).digest('hex');
}

function formatDateTime(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new CommandError('VALIDATION_FAILED', 'clock returned an invalid Date', { path: 'clock' });
  }
  const iso = date.toISOString();
  return `${iso.slice(0, 19)}.${iso.slice(20, 23)}000Z`;
}

/* ------------------------------------------------------------------ */
/* Repo (idempotency store)                                            */
/* ------------------------------------------------------------------ */

export interface StoredCommand {
  fingerprint: string;
  response: RecordResponse;
}

export interface SamplingCollectionRepo {
  find(idempotencyKey: string): StoredCommand | undefined;
  save(idempotencyKey: string, record: StoredCommand): void;
}

export function createInMemoryRepo(): SamplingCollectionRepo {
  const store = new Map<string, StoredCommand>();
  return {
    find(idempotencyKey: string): StoredCommand | undefined {
      return store.get(idempotencyKey);
    },
    save(idempotencyKey: string, record: StoredCommand): void {
      store.set(idempotencyKey, record);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

export type SamplingCollectionRecordHandler = (raw: unknown) => RecordResponse;

export interface HandlerDeps {
  repo?: SamplingCollectionRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createRecordHandler(deps: HandlerDeps = {}): SamplingCollectionRecordHandler {
  const repo = deps.repo ?? createInMemoryRepo();
  const now = deps.now ?? ((): Date => new Date());
  const newId = deps.newId ?? ((): string => randomUUID());

  return function handleSamplingCollectionRecord(raw: unknown): RecordResponse {
    const request = validateRecordRequest(raw);
    const fingerprint = fingerprintOf(request);

    const previous = repo.find(request.idempotencyKey);
    if (previous !== undefined) {
      if (previous.fingerprint !== fingerprint) {
        throw new CommandError(
          'IDEMPOTENCY_CONFLICT',
          `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
          { path: 'idempotencyKey', idempotencyKey: request.idempotencyKey },
        );
      }
      return {
        status: 'completed',
        receipt: { ...previous.response.receipt, replayed: true },
        result: {
          collection: { ...previous.response.result.collection },
          originInputRevisionId: previous.response.result.originInputRevisionId,
        },
      };
    }

    const completedAt = formatDateTime(now());
    const receiptId = newId();
    const collectionId = newId();
    const controlId = newId();
    const committedCollectionVersion = (BigInt(request.payload.inspection.expectedVersion) + 1n).toString();

    const pieceControls: AffectedObject[] = request.payload.pieces.map(() => ({
      objectType: 'quality_sample_piece_control',
      objectId: newId(),
      revisionRef: { kind: 'cas', committedVersion: '1' },
    }));

    const affectedObjects: AffectedObject[] = [
      {
        objectType: 'quality_sampling_collection_control',
        objectId: controlId,
        revisionRef: { kind: 'cas', committedVersion: committedCollectionVersion },
      },
      ...pieceControls,
      {
        objectType: 'approval_command_binding',
        objectId: receiptId,
        revisionRef: { kind: 'cas', committedVersion: '1' },
      },
    ];

    const response: RecordResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: RESULT_KIND,
        completedAt,
        replayed: false,
        affectedObjects,
      },
      result: {
        collection: { collectionId, controlId, version: '1', status: 'active' },
        originInputRevisionId: request.payload.sourceInputRevisionId ?? newId(),
      },
    };

    repo.save(request.idempotencyKey, { fingerprint, response });
    return response;
  };
}

/** Default process-wide handler instance (in-memory idempotency store). */
export const handleSamplingCollectionRecord: SamplingCollectionRecordHandler = createRecordHandler();
