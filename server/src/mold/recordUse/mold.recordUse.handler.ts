import { randomUUID } from 'node:crypto';

export type MoldRecordUseErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT';

export class MoldRecordUseError extends Error {
  readonly code: MoldRecordUseErrorCode;
  readonly status: number;
  readonly details: unknown;

  constructor(
    code: MoldRecordUseErrorCode,
    message: string,
    status: number,
    details?: unknown,
  ) {
    super(message);
    this.name = 'MoldRecordUseError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type UseKind = 'production' | 'trial' | 'sample' | 'rework';
export type LifeWeightBasis = 'actual_weight' | 'billet_geometry';

export interface ObjectRef {
  id: string;
  expectedVersion: number;
}

export interface RecordUsePayload {
  mold: ObjectRef;
  workOperation: ObjectRef;
  reportLineId: string;
  useKind: UseKind;
  startsAt: string;
  endsAt: string;
  outputWeightKg: string;
  billetCount: number;
  lifeWeightBasis: LifeWeightBasis;
  lifePolicyRevisionId: string;
  originEventKey: string;
  billetLengthMm?: string;
  billetDiameterMm?: string;
}

export interface RecordUseRequest {
  schemaVersion: 'u21-core.1';
  idempotencyKey: string;
  businessDate?: string;
  reason?: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: RecordUsePayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface Receipt {
  receiptId: string;
  commandCode: 'mold.recordUse';
  idempotencyKey: string;
  resultKind: 'recorded';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface RecordUseResult {
  moldUseId: string;
}

export interface RecordUseResponse {
  status: 'completed';
  receipt: Receipt;
  result: RecordUseResult;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: RecordUseResponse;
}

export interface MoldRecordUseStore {
  getIdempotencyRecord(key: string): IdempotencyRecord | undefined;
  putIdempotencyRecord(key: string, record: IdempotencyRecord): void;
  getObjectVersion(objectType: string, objectId: string): number | undefined;
  setObjectVersion(objectType: string, objectId: string, version: number): void;
}

export function createInMemoryMoldRecordUseStore(): MoldRecordUseStore {
  const idempotencyRecords = new Map<string, IdempotencyRecord>();
  const objectVersions = new Map<string, number>();
  const objectKey = (objectType: string, objectId: string): string => `${objectType}:${objectId}`;
  return {
    getIdempotencyRecord(key: string): IdempotencyRecord | undefined {
      return idempotencyRecords.get(key);
    },
    putIdempotencyRecord(key: string, record: IdempotencyRecord): void {
      idempotencyRecords.set(key, record);
    },
    getObjectVersion(objectType: string, objectId: string): number | undefined {
      return objectVersions.get(objectKey(objectType, objectId));
    },
    setObjectVersion(objectType: string, objectId: string, version: number): void {
      objectVersions.set(objectKey(objectType, objectId), version);
    },
  };
}

function invalid(path: string, message: string): never {
  throw new MoldRecordUseError('INVALID_ARGUMENT', `Invalid request at ${path}: ${message}`, 400, { path });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requirePlainObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    invalid(path, 'must be an object');
  }
  return value;
}

function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      invalid(`${path}.${key}`, 'is not an allowed property');
    }
  }
}

function requireStringField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    invalid(`${path}.${key}`, 'must be a string');
  }
  if (value.length < minLength) {
    invalid(`${path}.${key}`, `must have at least ${minLength} character(s)`);
  }
  if (value.length > maxLength) {
    invalid(`${path}.${key}`, `must have at most ${maxLength} character(s)`);
  }
  return value;
}

function optionalStringField(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string | undefined {
  if (obj[key] === undefined) {
    return undefined;
  }
  return requireStringField(obj, key, path, minLength, maxLength);
}

function requireInteger(value: unknown, path: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    invalid(path, `must be an integer greater than or equal to ${min}`);
  }
  return value;
}

function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalid(path, `must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    invalid(path, 'must be a UUID');
  }
  return value;
}

const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function requireDate(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    invalid(path, 'must be a date in YYYY-MM-DD format');
  }
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(timestamp)) {
    invalid(path, 'must be a valid calendar date');
  }
  if (new Date(timestamp).toISOString().slice(0, 10) !== value) {
    invalid(path, 'must be a valid calendar date');
  }
  return value;
}

const DATE_TIME_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

function requireDateTime(value: unknown, path: string): string {
  if (
    typeof value !== 'string' ||
    !DATE_TIME_PATTERN.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    invalid(path, 'must be a valid date-time with timezone');
  }
  return value;
}

const DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:[.][0-9]{1,6})?$/;

function requireDecimal(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) {
    invalid(path, 'must be a non-negative decimal string with up to 6 fractional digits');
  }
  return value;
}

function optionalDecimal(value: unknown, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireDecimal(value, path);
}

function parseObjectRef(value: unknown, path: string): ObjectRef {
  const obj = requirePlainObject(value, path);
  assertNoUnknownKeys(obj, ['id', 'expectedVersion'], path);
  return {
    id: requireUuid(obj['id'], `${path}.id`),
    expectedVersion: requireInteger(obj['expectedVersion'], `${path}.expectedVersion`, 1),
  };
}

const PAYLOAD_KEYS = [
  'mold',
  'workOperation',
  'reportLineId',
  'useKind',
  'startsAt',
  'endsAt',
  'outputWeightKg',
  'billetCount',
  'lifeWeightBasis',
  'lifePolicyRevisionId',
  'originEventKey',
  'billetLengthMm',
  'billetDiameterMm',
] as const;

function parsePayload(value: unknown): RecordUsePayload {
  const obj = requirePlainObject(value, 'payload');
  assertNoUnknownKeys(obj, PAYLOAD_KEYS, 'payload');

  const mold = parseObjectRef(obj['mold'], 'payload.mold');
  const workOperation = parseObjectRef(obj['workOperation'], 'payload.workOperation');
  const reportLineId = requireUuid(obj['reportLineId'], 'payload.reportLineId');
  const useKind = requireEnum(
    obj['useKind'],
    ['production', 'trial', 'sample', 'rework'] as const,
    'payload.useKind',
  );
  const startsAt = requireDateTime(obj['startsAt'], 'payload.startsAt');
  const endsAt = requireDateTime(obj['endsAt'], 'payload.endsAt');
  if (Date.parse(endsAt) < Date.parse(startsAt)) {
    invalid('payload.endsAt', 'must not be earlier than payload.startsAt');
  }
  const outputWeightKg = requireDecimal(obj['outputWeightKg'], 'payload.outputWeightKg');
  const billetCount = requireInteger(obj['billetCount'], 'payload.billetCount', 1);
  const lifeWeightBasis = requireEnum(
    obj['lifeWeightBasis'],
    ['actual_weight', 'billet_geometry'] as const,
    'payload.lifeWeightBasis',
  );
  const lifePolicyRevisionId = requireUuid(
    obj['lifePolicyRevisionId'],
    'payload.lifePolicyRevisionId',
  );
  const originEventKey = requireStringField(obj, 'originEventKey', 'payload', 1, 2000);
  const billetLengthMm = optionalDecimal(obj['billetLengthMm'], 'payload.billetLengthMm');
  const billetDiameterMm = optionalDecimal(obj['billetDiameterMm'], 'payload.billetDiameterMm');

  if (lifeWeightBasis === 'billet_geometry') {
    if (billetLengthMm === undefined) {
      invalid('payload.billetLengthMm', 'is required when lifeWeightBasis is billet_geometry');
    }
    if (billetDiameterMm === undefined) {
      invalid('payload.billetDiameterMm', 'is required when lifeWeightBasis is billet_geometry');
    }
    if (!(Number(billetLengthMm) > 0)) {
      invalid('payload.billetLengthMm', 'must be positive when lifeWeightBasis is billet_geometry');
    }
    if (!(Number(billetDiameterMm) > 0)) {
      invalid('payload.billetDiameterMm', 'must be positive when lifeWeightBasis is billet_geometry');
    }
  }

  const payload: RecordUsePayload = {
    mold,
    workOperation,
    reportLineId,
    useKind,
    startsAt,
    endsAt,
    outputWeightKg,
    billetCount,
    lifeWeightBasis,
    lifePolicyRevisionId,
    originEventKey,
  };
  if (billetLengthMm !== undefined) {
    payload.billetLengthMm = billetLengthMm;
  }
  if (billetDiameterMm !== undefined) {
    payload.billetDiameterMm = billetDiameterMm;
  }
  return payload;
}

const REQUEST_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
] as const;

export function validateRecordUseRequest(input: unknown): RecordUseRequest {
  const body = requirePlainObject(input, 'request');
  assertNoUnknownKeys(body, REQUEST_KEYS, 'request');

  if (body['schemaVersion'] !== 'u21-core.1') {
    invalid('request.schemaVersion', 'must equal u21-core.1');
  }

  const request: RecordUseRequest = {
    schemaVersion: 'u21-core.1',
    idempotencyKey: requireStringField(body, 'idempotencyKey', 'request', 1, 128),
    payload: parsePayload(body['payload']),
  };

  const businessDateValue = body['businessDate'];
  if (businessDateValue !== undefined) {
    request.businessDate = requireDate(businessDateValue, 'request.businessDate');
  }

  const reason = optionalStringField(body, 'reason', 'request', 1, 2000);
  if (reason !== undefined) {
    request.reason = reason;
  }

  const approvalRefValue = body['approvalRef'];
  if (approvalRefValue !== undefined) {
    request.approvalRef = requireUuid(approvalRefValue, 'request.approvalRef');
  }

  const dependencySnapshotIdValue = body['dependencySnapshotId'];
  if (dependencySnapshotIdValue !== undefined) {
    request.dependencySnapshotId = requireUuid(
      dependencySnapshotIdValue,
      'request.dependencySnapshotId',
    );
  }

  return request;
}

function encodeJson(value: unknown): string {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'null' : encoded;
}

function stableStringify(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return encodeJson(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${encodeJson(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return encodeJson(String(value));
}

function cloneResponse(response: RecordUseResponse, replayed: boolean): RecordUseResponse {
  return {
    status: 'completed',
    receipt: {
      ...response.receipt,
      replayed,
      affectedObjects: response.receipt.affectedObjects.map((item) => ({ ...item })),
    },
    result: { ...response.result },
  };
}

function resolveNextVersion(
  store: MoldRecordUseStore,
  objectType: string,
  objectId: string,
  expectedVersion: number,
): number {
  const currentVersion = store.getObjectVersion(objectType, objectId);
  if (currentVersion !== undefined && currentVersion !== expectedVersion) {
    throw new MoldRecordUseError(
      'VERSION_CONFLICT',
      `Version conflict for ${objectType} ${objectId}: current version is ${currentVersion}, request expected ${expectedVersion}`,
      409,
      { objectType, objectId, currentVersion, expectedVersion },
    );
  }
  return (currentVersion ?? expectedVersion) + 1;
}

export interface MoldRecordUseHandlerDependencies {
  readonly store?: MoldRecordUseStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type MoldRecordUseHandler = (input: unknown) => Promise<RecordUseResponse>;

export function createMoldRecordUseHandler(
  dependencies: MoldRecordUseHandlerDependencies = {},
): MoldRecordUseHandler {
  const store = dependencies.store ?? createInMemoryMoldRecordUseStore();
  const now = dependencies.now ?? (() => new Date());
  const newId = dependencies.newId ?? randomUUID;

  return async function moldRecordUse(input: unknown): Promise<RecordUseResponse> {
    const request = validateRecordUseRequest(input);
    const fingerprint = stableStringify(request);

    const existing = store.getIdempotencyRecord(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new MoldRecordUseError(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key ${request.idempotencyKey} was already used with a different request`,
          409,
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return cloneResponse(existing.response, true);
    }

    const { payload } = request;
    const moldVersion = resolveNextVersion(
      store,
      'mold',
      payload.mold.id,
      payload.mold.expectedVersion,
    );
    const workOperationVersion = resolveNextVersion(
      store,
      'workOperation',
      payload.workOperation.id,
      payload.workOperation.expectedVersion,
    );

    const moldUseId = newId();
    const receiptId = newId();
    const completedAt = now().toISOString();

    const response: RecordUseResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: 'mold.recordUse',
        idempotencyKey: request.idempotencyKey,
        resultKind: 'recorded',
        completedAt,
        replayed: false,
        affectedObjects: [
          { objectType: 'mold', objectId: payload.mold.id, version: moldVersion },
          {
            objectType: 'workOperation',
            objectId: payload.workOperation.id,
            version: workOperationVersion,
          },
          { objectType: 'moldUse', objectId: moldUseId, version: 1 },
        ],
      },
      result: { moldUseId },
    };

    store.setObjectVersion('mold', payload.mold.id, moldVersion);
    store.setObjectVersion('workOperation', payload.workOperation.id, workOperationVersion);
    store.setObjectVersion('moldUse', moldUseId, 1);
    store.putIdempotencyRecord(request.idempotencyKey, { fingerprint, response });

    return cloneResponse(response, false);
  };
}

export const moldRecordUseHandler: MoldRecordUseHandler = createMoldRecordUseHandler();
export const handler = moldRecordUseHandler;
export default moldRecordUseHandler;
