import { createHash, randomUUID } from 'node:crypto';

export const CREATE_DRAFT_COMMAND_CODE = 'quality.samplingMethodAvailability.createDraft' as const;
export const REQUEST_SCHEMA_VERSION = 'u21-sampling-method-availability.1' as const;
export const BODY_SCHEMA_VERSION = 'quality.sampling-method-availability-draft.1' as const;
export const SAMPLING_METHOD_AVAILABILITY_DRAFT_TYPE = 'quality.samplingMethodAvailabilityDraft' as const;

export type SamplingMethodAvailabilityAction = 'suspend' | 'resume' | 'retire';

export interface CreateDraftBody {
  schemaVersion: typeof BODY_SCHEMA_VERSION;
  methodRevisionId: string;
  controlId: string;
  expectedControlVersion: string;
  actionCode: SamplingMethodAvailabilityAction;
  reason: string;
}

export interface CreateDraftRequest {
  schemaVersion: typeof REQUEST_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    body: CreateDraftBody;
  };
}

export interface CreateDraftRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface CreateDraftAffectedObject {
  objectType: 'domain_draft';
  objectId: string;
  revisionRef: CreateDraftRevisionRef;
}

export interface CreateDraftReceipt {
  receiptId: string;
  commandCode: typeof CREATE_DRAFT_COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: [CreateDraftAffectedObject];
}

export interface CreateDraftResult {
  draftId: string;
  draftVersion: string;
  draftRevisionId: string;
  contentDigest: string;
  draftType: typeof SAMPLING_METHOD_AVAILABILITY_DRAFT_TYPE;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CreateDraftReceipt;
  result: CreateDraftResult;
}

export class CreateDraftError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: string, message: string, status = 400, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'CreateDraftError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const TOP_LEVEL_KEYS = new Set(['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload']);
const PAYLOAD_KEYS = new Set(['body']);
const BODY_KEYS = new Set(['schemaVersion', 'methodRevisionId', 'controlId', 'expectedControlVersion', 'actionCode', 'reason']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_BIGINT = BigInt('9223372036854775807');

function fail(path: string, message: string): never {
  throw new CreateDraftError('VALIDATION_ERROR', `${path}: ${message}`, 400, { path, message });
}

function joinPath(base: string, key: string): string {
  return base === '' ? key : `${base}.${key}`;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function assertObject(value: unknown, path: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'must be an object');
  }
}

function assertNoUnknownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail(joinPath(path, key), 'is not allowed');
    }
  }
}

function requireString(
  value: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const raw = value[key];
  const propertyPath = joinPath(path, key);
  if (typeof raw !== 'string') {
    fail(propertyPath, 'must be a string');
  }
  const length = codePointLength(raw);
  if (length < minLength) {
    fail(propertyPath, `must have at least ${minLength} character(s)`);
  }
  if (length > maxLength) {
    fail(propertyPath, `must have at most ${maxLength} character(s)`);
  }
  return raw;
}

function requireUuid(value: Record<string, unknown>, key: string, path: string): string {
  const raw = requireString(value, key, path, 1, 36);
  if (!UUID_PATTERN.test(raw)) {
    fail(joinPath(path, key), 'must be a UUID');
  }
  return raw;
}

function requirePositiveBigIntString(value: Record<string, unknown>, key: string, path: string): string {
  const raw = requireString(value, key, path, 1, 19);
  const propertyPath = joinPath(path, key);
  if (!POSITIVE_BIGINT_PATTERN.test(raw)) {
    fail(propertyPath, 'must be a positive BIGINT decimal string without leading zeros');
  }
  const parsed = BigInt(raw);
  if (parsed <= BigInt(0) || parsed > MAX_BIGINT) {
    fail(propertyPath, 'must be a positive BIGINT within signed 64-bit range');
  }
  return raw;
}

function requireActionCode(value: Record<string, unknown>, key: string, path: string): SamplingMethodAvailabilityAction {
  const raw = requireString(value, key, path, 1, 20);
  if (raw !== 'suspend' && raw !== 'resume' && raw !== 'retire') {
    fail(joinPath(path, key), 'must be one of suspend, resume, retire');
  }
  return raw;
}

function isValidDateOnly(value: string): boolean {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (match === null) {
    return false;
  }
  const yearText = match[1];
  const monthText = match[2];
  const dayText = match[3];
  if (yearText === undefined || monthText === undefined || dayText === undefined) {
    return false;
  }
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  return day <= daysInMonth(year, month);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      output[key] = canonicalize(record[key]);
    }
    return output;
  }
  return value;
}

function stableStringify(value: unknown): string {
  const serialized = JSON.stringify(canonicalize(value));
  if (serialized === undefined) {
    throw new CreateDraftError('INTERNAL_ERROR', 'Unable to serialize request fingerprint', 500);
  }
  return serialized;
}

function parseCreateDraftRequest(input: unknown): CreateDraftRequest {
  assertObject(input, '$');
  assertNoUnknownKeys(input, TOP_LEVEL_KEYS, '$');

  const schemaVersion = requireString(input, 'schemaVersion', '$', 1, 100);
  if (schemaVersion !== REQUEST_SCHEMA_VERSION) {
    fail('$.schemaVersion', `must be ${REQUEST_SCHEMA_VERSION}`);
  }

  const idempotencyKey = requireString(input, 'idempotencyKey', '$', 1, 128);
  const businessDate = requireString(input, 'businessDate', '$', 1, 10);
  if (!isValidDateOnly(businessDate)) {
    fail('$.businessDate', 'must be a valid calendar date in YYYY-MM-DD format');
  }

  const reason = requireString(input, 'reason', '$', 1, 2000);

  const payloadValue = input.payload;
  assertObject(payloadValue, '$.payload');
  assertNoUnknownKeys(payloadValue, PAYLOAD_KEYS, '$.payload');
  if (!Object.prototype.hasOwnProperty.call(payloadValue, 'body')) {
    fail('$.payload.body', 'is required');
  }

  const bodyValue = payloadValue.body;
  assertObject(bodyValue, '$.payload.body');
  assertNoUnknownKeys(bodyValue, BODY_KEYS, '$.payload.body');

  const bodySchemaVersion = requireString(bodyValue, 'schemaVersion', '$.payload.body', 1, 100);
  if (bodySchemaVersion !== BODY_SCHEMA_VERSION) {
    fail('$.payload.body.schemaVersion', `must be ${BODY_SCHEMA_VERSION}`);
  }

  const methodRevisionId = requireUuid(bodyValue, 'methodRevisionId', '$.payload.body');
  const controlId = requireUuid(bodyValue, 'controlId', '$.payload.body');
  const expectedControlVersion = requirePositiveBigIntString(bodyValue, 'expectedControlVersion', '$.payload.body');
  const actionCode = requireActionCode(bodyValue, 'actionCode', '$.payload.body');
  const bodyReason = requireString(bodyValue, 'reason', '$.payload.body', 1, 2000);

  return {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      body: {
        schemaVersion: BODY_SCHEMA_VERSION,
        methodRevisionId,
        controlId,
        expectedControlVersion,
        actionCode,
        reason: bodyReason,
      },
    },
  };
}

interface StoredCommandResult {
  readonly fingerprint: string;
  readonly response: CreateDraftResponse;
}

const commandResultRepo = new Map<string, StoredCommandResult>();

function findCommandResult(idempotencyKey: string): StoredCommandResult | undefined {
  return commandResultRepo.get(idempotencyKey);
}

function saveCommandResult(idempotencyKey: string, result: StoredCommandResult): void {
  commandResultRepo.set(idempotencyKey, result);
}

function cloneResponse(response: CreateDraftResponse): CreateDraftResponse {
  return JSON.parse(JSON.stringify(response)) as CreateDraftResponse;
}

function buildResponse(request: CreateDraftRequest): CreateDraftResponse {
  const draftId = randomUUID();
  const draftVersion = '1';
  const draftRevisionId = randomUUID();
  const contentDigest = createHash('sha256').update(stableStringify(request.payload.body)).digest('hex');
  const affectedObject: CreateDraftAffectedObject = {
    objectType: 'domain_draft',
    objectId: draftId,
    revisionRef: {
      kind: 'cas',
      committedVersion: draftVersion,
    },
  };

  return {
    status: 'completed',
    receipt: {
      receiptId: randomUUID(),
      commandCode: CREATE_DRAFT_COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'draft',
      completedAt: new Date().toISOString(),
      replayed: false,
      affectedObjects: [affectedObject],
    },
    result: {
      draftId,
      draftVersion,
      draftRevisionId,
      contentDigest,
      draftType: SAMPLING_METHOD_AVAILABILITY_DRAFT_TYPE,
    },
  };
}

function createDraftService(request: CreateDraftRequest): CreateDraftResponse {
  const fingerprint = stableStringify(request);
  const existing = findCommandResult(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new CreateDraftError(
        'IDEMPOTENCY_CONFLICT',
        'The idempotencyKey was already used with a different request payload',
        409,
        { idempotencyKey: request.idempotencyKey },
      );
    }
    const replayed = cloneResponse(existing.response);
    replayed.receipt.replayed = true;
    return replayed;
  }

  const response = buildResponse(request);
  saveCommandResult(request.idempotencyKey, { fingerprint, response: cloneResponse(response) });
  return cloneResponse(response);
}

export function createDraftHandler(input: unknown): CreateDraftResponse {
  const request = parseCreateDraftRequest(input);
  return createDraftService(request);
}

export const handler = createDraftHandler;
export const createDraft = createDraftHandler;
export default createDraftHandler;
