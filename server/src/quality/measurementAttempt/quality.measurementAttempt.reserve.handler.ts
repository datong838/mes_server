import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;
export const COMMAND_CODE = 'quality.measurementAttempt.reserve' as const;
export const RESULT_KIND = 'measurement_attempt_reserved' as const;

const MAX_BIGINT_DECIMAL = '9223372036854775807';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type CommandErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'VERSION_OVERFLOW'
  | 'PIECE_DUPLICATE';

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: CommandErrorCode, status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface ControlRef {
  id: string;
  expectedVersion: string;
}

export interface ReserveRequestPayload {
  inspection: ControlRef;
  collectionControl: ControlRef;
  groupId: string;
  pieceControls: ControlRef[];
}

export interface ReserveRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: ReserveRequestPayload;
}

export type AffectedObjectType =
  | 'quality_sample_piece_control'
  | 'quality_sampling_collection_control'
  | 'quality_measurement_attempt_control'
  | 'approval_command_binding';

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: {
    kind: 'cas';
    committedVersion: string;
  };
}

export interface ReservedPiece {
  pieceControlId: string;
  version: string;
}

export interface ReserveResponse {
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: typeof COMMAND_CODE;
    idempotencyKey: string;
    resultKind: typeof RESULT_KIND;
    completedAt: string;
    replayed: boolean;
    affectedObjects: AffectedObject[];
  };
  result: {
    attempt: {
      attemptId: string;
      controlId: string;
      version: '1';
      status: 'reserved';
    };
    pieces: ReservedPiece[];
  };
}

interface IdempotencyRecord {
  fingerprint: string;
  response: ReserveResponse;
}

const idempotencyStore = new Map<string, IdempotencyRecord>();
const inspectionVersions = new Map<string, string>();
const collectionVersions = new Map<string, string>();
const pieceVersions = new Map<string, string>();

function invalid(path: string, message: string): CommandError {
  return new CommandError('INVALID_REQUEST', 400, `${path}: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireKey(obj: Record<string, unknown>, key: string, path: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) {
    throw invalid(`${path}.${key}`, 'is required');
  }
  return obj[key];
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw invalid(`${path}.${key}`, 'is not allowed');
    }
  }
}

function parseString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw invalid(path, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    throw invalid(path, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function isPositiveBigintDecimal(value: string): boolean {
  if (!/^[1-9][0-9]*$/.test(value)) {
    return false;
  }
  if (value.length < 19) {
    return true;
  }
  if (value.length > 19) {
    return false;
  }
  return value <= MAX_BIGINT_DECIMAL;
}

function parseBigintVersion(value: unknown, path: string): string {
  const text = parseString(value, path, 1, 19);
  if (!isPositiveBigintDecimal(text)) {
    throw invalid(path, 'must be a positive BIGINT decimal string');
  }
  return text;
}

function parseUuid(value: unknown, path: string): string {
  const text = parseString(value, path, 1, 64);
  if (!UUID_PATTERN.test(text)) {
    throw invalid(path, 'must be a uuid');
  }
  return text;
}

function parseBusinessDate(value: unknown, path: string): string {
  const text = parseString(value, path, 10, 10);
  if (!DATE_PATTERN.test(text)) {
    throw invalid(path, 'must be a date in YYYY-MM-DD format');
  }
  const parts = text.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw invalid(path, 'must be a real calendar date');
  }
  return text;
}

function parseControlRef(value: unknown, path: string): ControlRef {
  if (!isPlainObject(value)) {
    throw invalid(path, 'must be an object');
  }
  assertAllowedKeys(value, ['id', 'expectedVersion'], path);
  const id = parseUuid(requireKey(value, 'id', path), `${path}.id`);
  const expectedVersion = parseBigintVersion(requireKey(value, 'expectedVersion', path), `${path}.expectedVersion`);
  return { id, expectedVersion };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const json = JSON.stringify(value);
    return json === undefined ? 'null' : json;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

function parsePayload(value: unknown, path: string): ReserveRequestPayload {
  if (!isPlainObject(value)) {
    throw invalid(path, 'must be an object');
  }
  assertAllowedKeys(value, ['inspection', 'collectionControl', 'groupId', 'pieceControls'], path);
  const inspection = parseControlRef(requireKey(value, 'inspection', path), `${path}.inspection`);
  const collectionControl = parseControlRef(requireKey(value, 'collectionControl', path), `${path}.collectionControl`);
  const groupId = parseUuid(requireKey(value, 'groupId', path), `${path}.groupId`);
  const rawPieceControls = requireKey(value, 'pieceControls', path);
  if (!Array.isArray(rawPieceControls)) {
    throw invalid(`${path}.pieceControls`, 'must be an array');
  }
  if (rawPieceControls.length < 1 || rawPieceControls.length > 500) {
    throw invalid(`${path}.pieceControls`, 'length must be between 1 and 500');
  }
  const pieceControls = rawPieceControls.map((item, index) => parseControlRef(item, `${path}.pieceControls[${index}]`));
  const seenIds = new Set<string>();
  const seenFingerprints = new Set<string>();
  for (const piece of pieceControls) {
    if (seenIds.has(piece.id)) {
      throw new CommandError('PIECE_DUPLICATE', 400, `duplicate piece control id ${piece.id}`);
    }
    seenIds.add(piece.id);
    const fingerprint = stableStringify(piece);
    if (seenFingerprints.has(fingerprint)) {
      throw invalid(`${path}.pieceControls`, 'must contain unique items');
    }
    seenFingerprints.add(fingerprint);
  }
  return { inspection, collectionControl, groupId, pieceControls };
}

export function parseReserveRequest(input: unknown): ReserveRequest {
  if (!isPlainObject(input)) {
    throw invalid('request', 'must be an object');
  }
  assertAllowedKeys(input, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], 'request');
  const schemaVersion = requireKey(input, 'schemaVersion', 'request');
  if (schemaVersion !== SCHEMA_VERSION) {
    throw invalid('request.schemaVersion', `must equal ${SCHEMA_VERSION}`);
  }
  const idempotencyKey = parseString(requireKey(input, 'idempotencyKey', 'request'), 'request.idempotencyKey', 1, 128);
  const businessDate = parseBusinessDate(requireKey(input, 'businessDate', 'request'), 'request.businessDate');
  const reason = parseString(requireKey(input, 'reason', 'request'), 'request.reason', 1, 2000);
  const payload = parsePayload(requireKey(input, 'payload', 'request'), 'request.payload');
  return { schemaVersion: SCHEMA_VERSION, idempotencyKey, businessDate, reason, payload };
}

function currentVersion(store: Map<string, string>, id: string): string {
  return store.get(id) ?? '1';
}

function assertVersion(store: Map<string, string>, objectId: string, expectedVersion: string, objectName: string): void {
  const actual = currentVersion(store, objectId);
  if (actual !== expectedVersion) {
    throw new CommandError('VERSION_CONFLICT', 409, `${objectName} ${objectId} expected version ${expectedVersion} but current version is ${actual}`, {
      objectId,
      expectedVersion,
      currentVersion: actual,
    });
  }
}

function incrementDecimal(value: string): string {
  const digits = value.split('');
  let carry = 1;
  for (let index = digits.length - 1; index >= 0 && carry === 1; index -= 1) {
    const nextDigit = digits[index]!.charCodeAt(0) - 48 + carry;
    digits[index] = String(nextDigit % 10);
    carry = Math.floor(nextDigit / 10);
  }
  if (carry === 1) {
    digits.unshift('1');
  }
  const next = digits.join('');
  if (!isPositiveBigintDecimal(next)) {
    throw new CommandError('VERSION_OVERFLOW', 409, `cannot increment version ${value}`);
  }
  return next;
}

function nowMicroUtc(): string {
  const iso = new Date().toISOString();
  return iso.replace(/\.(\d{3})Z$/, '.$1000Z');
}

function cloneResponse(response: ReserveResponse): ReserveResponse {
  return JSON.parse(JSON.stringify(response)) as ReserveResponse;
}

export async function handler(input: unknown): Promise<ReserveResponse> {
  const request = parseReserveRequest(input);
  const fingerprint = stableStringify(request);
  const prior = idempotencyStore.get(request.idempotencyKey);
  if (prior !== undefined) {
    if (prior.fingerprint !== fingerprint) {
      throw new CommandError('IDEMPOTENCY_CONFLICT', 409, `idempotencyKey ${request.idempotencyKey} was used with a different request`);
    }
    const replay = cloneResponse(prior.response);
    replay.receipt.replayed = true;
    return replay;
  }

  const { inspection, collectionControl, pieceControls } = request.payload;
  assertVersion(inspectionVersions, inspection.id, inspection.expectedVersion, 'inspection');
  assertVersion(collectionVersions, collectionControl.id, collectionControl.expectedVersion, 'collectionControl');
  for (const piece of pieceControls) {
    assertVersion(pieceVersions, piece.id, piece.expectedVersion, 'pieceControl');
  }

  const nextCollectionVersion = incrementDecimal(collectionControl.expectedVersion);
  const nextPieceVersions = pieceControls.map((piece) => incrementDecimal(piece.expectedVersion));

  const attemptId = randomUUID();
  const attemptControlId = randomUUID();
  const receiptId = randomUUID();
  const completedAt = nowMicroUtc();

  const affectedObjects: AffectedObject[] = [
    {
      objectType: 'quality_measurement_attempt_control',
      objectId: attemptControlId,
      revisionRef: { kind: 'cas', committedVersion: '1' },
    },
    {
      objectType: 'quality_sampling_collection_control',
      objectId: collectionControl.id,
      revisionRef: { kind: 'cas', committedVersion: nextCollectionVersion },
    },
    ...pieceControls.map((piece, index) => ({
      objectType: 'quality_sample_piece_control' as const,
      objectId: piece.id,
      revisionRef: { kind: 'cas' as const, committedVersion: nextPieceVersions[index]! },
    })),
  ];

  const pieces: ReservedPiece[] = pieceControls.map((piece, index) => ({
    pieceControlId: piece.id,
    version: nextPieceVersions[index]!,
  }));

  const response: ReserveResponse = {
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
      attempt: {
        attemptId,
        controlId: attemptControlId,
        version: '1',
        status: 'reserved',
      },
      pieces,
    },
  };

  collectionVersions.set(collectionControl.id, nextCollectionVersion);
  pieceControls.forEach((piece, index) => {
    pieceVersions.set(piece.id, nextPieceVersions[index]!);
  });
  idempotencyStore.set(request.idempotencyKey, { fingerprint, response });

  return cloneResponse(response);
}

export const handle = handler;
export const reserve = handler;
export const commandHandler = handler;
export const api = { commandCode: COMMAND_CODE, handler };
export default handler;
