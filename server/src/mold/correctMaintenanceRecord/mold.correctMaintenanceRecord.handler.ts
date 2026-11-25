import { createHash } from 'node:crypto';

/* ===================================================================== */
/* 1. Contract constants & types (frozen schema u22-mold-maintenance.2)   */
/* ===================================================================== */

export const SCHEMA_VERSION = 'u22-mold-maintenance.design.2' as const;
export const COMMAND_CODE = 'mold.correctMaintenanceRecord' as const;

const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const REASON_MAX_LENGTH = 2000;
const MAX_INT64 = 9223372036854775807n;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const DATE_TIME_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const COMPLETED_AT_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$/;

export type MaintenanceKind = 'repair' | 'service' | 'clean';
export type MaintenanceRequestState = 'started' | 'completed' | 'cancelled';
export type MaintenanceExecutionStatus = 'open' | 'completed' | 'cancelled';

const MAINTENANCE_KINDS: readonly MaintenanceKind[] = ['repair', 'service', 'clean'];

function isMaintenanceKind(value: string): value is MaintenanceKind {
  return (MAINTENANCE_KINDS as readonly string[]).includes(value);
}

export interface DocumentRef {
  schemaRevisionId: string;
  documentRevisionId: string;
  digest: string;
}

export interface VersionedRef {
  id: string;
  expectedVersion: string;
}

export interface SourceEventRef {
  namespace: string;
  key: string;
}

export interface CorrectMaintenanceRecordPayload {
  mold: VersionedRef;
  maintenancePolicyRevisionId: string;
  sourceCapture: DocumentRef;
  sourceSetDigest: string;
  sourceEvent: SourceEventRef;
  request: VersionedRef;
  maintenance: VersionedRef;
  expectedCurrentEventId: string;
  supersedesEventId?: string;
  maintenanceKind?: MaintenanceKind;
  plannedStartAt?: string | null;
  plannedFinishAt?: string | null;
}

export interface CorrectMaintenanceRecordRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  subjectId: string;
  approvalRef: string;
  authorizationPolicyRevisionId: string;
  approvalDecisionEvidence: DocumentRef;
  dependencySnapshotId: string;
  payload: CorrectMaintenanceRecordPayload;
}

export interface CorrectedRequestView {
  id: string;
  version: string;
  moldId: string;
  requestState: MaintenanceRequestState;
  maintenanceKind: MaintenanceKind;
  plannedStartAt: string | null;
  plannedFinishAt: string | null;
  requestDocument: DocumentRef;
  currentApprovalBindingId: string | null;
}

export interface CorrectedExecutionView {
  id: string;
  version: string;
  requestId: string;
  moldId: string;
  status: MaintenanceExecutionStatus;
  startedAt: string;
  finishedAt: string | null;
}

export interface CorrectMaintenanceRecordReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  requestDigest: string;
  completedAt: string;
  replayed: false;
}

export interface CorrectMaintenanceRecordResult {
  kind: 'record_corrected';
  request: CorrectedRequestView;
  execution: CorrectedExecutionView;
}

export interface CorrectMaintenanceRecordResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  status: 'completed';
  receipt: CorrectMaintenanceRecordReceipt;
  result: CorrectMaintenanceRecordResult;
}

/* ===================================================================== */
/* 2. Error model                                                         */
/* ===================================================================== */

export type ErrorCode = 'INVALID_REQUEST' | 'IDEMPOTENCY_KEY_CONFLICT';

export interface FieldError {
  path: string;
  message: string;
}

export class HandlerError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: 400 | 409;
  readonly details: FieldError[];

  constructor(code: ErrorCode, httpStatus: 400 | 409, message: string, details: FieldError[] = []) {
    super(message);
    this.name = 'HandlerError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

/* ===================================================================== */
/* 3. Input validation                                                    */
/* ===================================================================== */

class Collector {
  readonly errors: FieldError[] = [];

  add(path: string, message: string): void {
    this.errors.push({ path, message });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(
  c: Collector,
  path: string,
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    c.add(path, 'must be an object');
    return undefined;
  }
  return value;
}

interface StringOptions {
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  patternMessage?: string;
}

function requireString(
  c: Collector,
  path: string,
  value: unknown,
  options: StringOptions = {},
): string | undefined {
  if (typeof value !== 'string') {
    c.add(path, 'must be a string');
    return undefined;
  }
  if (options.minLength !== undefined && value.length < options.minLength) {
    c.add(path, `must contain at least ${options.minLength} character(s)`);
    return undefined;
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    c.add(path, `must contain at most ${options.maxLength} character(s)`);
    return undefined;
  }
  if (options.pattern !== undefined && !options.pattern.test(value)) {
    c.add(path, options.patternMessage ?? 'has an invalid format');
    return undefined;
  }
  return value;
}

function requireUuid(c: Collector, path: string, value: unknown): string | undefined {
  return requireString(c, path, value, {
    pattern: UUID_PATTERN,
    patternMessage: 'must be a uuid',
  });
}

function requireDigest(c: Collector, path: string, value: unknown): string | undefined {
  return requireString(c, path, value, {
    pattern: SHA256_PATTERN,
    patternMessage: 'must be a lowercase hex sha-256 digest (64 chars)',
  });
}

function requireVersion(c: Collector, path: string, value: unknown): string | undefined {
  const version = requireString(c, path, value, {
    pattern: VERSION_PATTERN,
    patternMessage: 'must be a positive decimal integer string',
  });
  if (version === undefined) {
    return undefined;
  }
  if (BigInt(version) > MAX_INT64) {
    c.add(path, 'must not exceed 9223372036854775807');
    return undefined;
  }
  return version;
}

function requireBusinessDate(c: Collector, path: string, value: unknown): string | undefined {
  const raw = requireString(c, path, value);
  if (raw === undefined) {
    return undefined;
  }
  if (!DATE_PATTERN.test(raw)) {
    c.add(path, 'must be an ISO date (YYYY-MM-DD)');
    return undefined;
  }
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    c.add(path, 'must be a real calendar date');
    return undefined;
  }
  return raw;
}

function requireNullableDateTime(
  c: Collector,
  path: string,
  value: unknown,
): string | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !DATE_TIME_PATTERN.test(value)) {
    c.add(path, 'must be an ISO date-time string or null');
    return undefined;
  }
  return value;
}

function rejectUnknownKeys(
  c: Collector,
  path: string,
  obj: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      c.add(`${path}.${key}`, 'is not an allowed property');
    }
  }
}

function requireDocumentRef(c: Collector, path: string, value: unknown): DocumentRef | undefined {
  const obj = requireObject(c, path, value);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(c, path, obj, ['schemaRevisionId', 'documentRevisionId', 'digest']);
  const schemaRevisionId = requireUuid(c, `${path}.schemaRevisionId`, obj['schemaRevisionId']);
  const documentRevisionId = requireUuid(c, `${path}.documentRevisionId`, obj['documentRevisionId']);
  const digest = requireDigest(c, `${path}.digest`, obj['digest']);
  if (schemaRevisionId === undefined || documentRevisionId === undefined || digest === undefined) {
    return undefined;
  }
  return { schemaRevisionId, documentRevisionId, digest };
}

function requireVersionedRef(c: Collector, path: string, value: unknown): VersionedRef | undefined {
  const obj = requireObject(c, path, value);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(c, path, obj, ['id', 'expectedVersion']);
  const id = requireUuid(c, `${path}.id`, obj['id']);
  const expectedVersion = requireVersion(c, `${path}.expectedVersion`, obj['expectedVersion']);
  if (id === undefined || expectedVersion === undefined) {
    return undefined;
  }
  return { id, expectedVersion };
}

function requireSourceEvent(c: Collector, path: string, value: unknown): SourceEventRef | undefined {
  const obj = requireObject(c, path, value);
  if (obj === undefined) {
    return undefined;
  }
  rejectUnknownKeys(c, path, obj, ['namespace', 'key']);
  const namespace = requireString(c, `${path}.namespace`, obj['namespace'], {
    minLength: 1,
    maxLength: 64,
  });
  const key = requireString(c, `${path}.key`, obj['key'], { minLength: 1, maxLength: 128 });
  if (namespace === undefined || key === undefined) {
    return undefined;
  }
  return { namespace, key };
}

function validatePayload(
  c: Collector,
  value: unknown,
): CorrectMaintenanceRecordPayload | undefined {
  const obj = requireObject(c, 'payload', value);
  if (obj === undefined) {
    return undefined;
  }

  const mold = requireVersionedRef(c, 'payload.mold', obj['mold']);
  const maintenancePolicyRevisionId = requireUuid(
    c,
    'payload.maintenancePolicyRevisionId',
    obj['maintenancePolicyRevisionId'],
  );
  const sourceCapture = requireDocumentRef(c, 'payload.sourceCapture', obj['sourceCapture']);
  const sourceSetDigest = requireDigest(c, 'payload.sourceSetDigest', obj['sourceSetDigest']);
  const sourceEvent = requireSourceEvent(c, 'payload.sourceEvent', obj['sourceEvent']);
  const request = requireVersionedRef(c, 'payload.request', obj['request']);
  const maintenance = requireVersionedRef(c, 'payload.maintenance', obj['maintenance']);
  const expectedCurrentEventId = requireUuid(
    c,
    'payload.expectedCurrentEventId',
    obj['expectedCurrentEventId'],
  );

  let supersedesEventId: string | undefined;
  if (obj['supersedesEventId'] !== undefined) {
    supersedesEventId = requireUuid(c, 'payload.supersedesEventId', obj['supersedesEventId']);
  }

  let maintenanceKind: MaintenanceKind | undefined;
  if (obj['maintenanceKind'] !== undefined) {
    const raw = obj['maintenanceKind'];
    if (typeof raw !== 'string' || !isMaintenanceKind(raw)) {
      c.add('payload.maintenanceKind', 'must be one of "repair", "service", "clean"');
    } else {
      maintenanceKind = raw;
    }
  }

  let plannedStartAt: string | null | undefined;
  if (obj['plannedStartAt'] !== undefined) {
    plannedStartAt = requireNullableDateTime(c, 'payload.plannedStartAt', obj['plannedStartAt']);
  }

  let plannedFinishAt: string | null | undefined;
  if (obj['plannedFinishAt'] !== undefined) {
    plannedFinishAt = requireNullableDateTime(c, 'payload.plannedFinishAt', obj['plannedFinishAt']);
  }

  if (
    mold === undefined ||
    maintenancePolicyRevisionId === undefined ||
    sourceCapture === undefined ||
    sourceSetDigest === undefined ||
    sourceEvent === undefined ||
    request === undefined ||
    maintenance === undefined ||
    expectedCurrentEventId === undefined
  ) {
    return undefined;
  }

  const payload: CorrectMaintenanceRecordPayload = {
    mold,
    maintenancePolicyRevisionId,
    sourceCapture,
    sourceSetDigest,
    sourceEvent,
    request,
    maintenance,
    expectedCurrentEventId,
  };
  if (supersedesEventId !== undefined) {
    payload.supersedesEventId = supersedesEventId;
  }
  if (maintenanceKind !== undefined) {
    payload.maintenanceKind = maintenanceKind;
  }
  if (plannedStartAt !== undefined) {
    payload.plannedStartAt = plannedStartAt;
  }
  if (plannedFinishAt !== undefined) {
    payload.plannedFinishAt = plannedFinishAt;
  }
  return payload;
}

export function validateCorrectMaintenanceRecordRequest(
  input: unknown,
): CorrectMaintenanceRecordRequest {
  if (!isPlainObject(input)) {
    throw new HandlerError('INVALID_REQUEST', 400, 'request body must be a JSON object', [
      { path: '$', message: 'must be an object' },
    ]);
  }

  const c = new Collector();

  if (input['schemaVersion'] !== SCHEMA_VERSION) {
    c.add('schemaVersion', `must be exactly "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = requireString(c, 'idempotencyKey', input['idempotencyKey'], {
    minLength: 1,
    maxLength: IDEMPOTENCY_KEY_MAX_LENGTH,
  });
  const businessDate = requireBusinessDate(c, 'businessDate', input['businessDate']);
  const reason = requireString(c, 'reason', input['reason'], {
    minLength: 1,
    maxLength: REASON_MAX_LENGTH,
  });
  if (reason !== undefined && reason.trim().length === 0) {
    c.add('reason', 'must not be blank');
  }
  const subjectId = requireUuid(c, 'subjectId', input['subjectId']);
  const approvalRef = requireUuid(c, 'approvalRef', input['approvalRef']);
  const authorizationPolicyRevisionId = requireUuid(
    c,
    'authorizationPolicyRevisionId',
    input['authorizationPolicyRevisionId'],
  );
  const approvalDecisionEvidence = requireDocumentRef(
    c,
    'approvalDecisionEvidence',
    input['approvalDecisionEvidence'],
  );
  const dependencySnapshotId = requireUuid(
    c,
    'dependencySnapshotId',
    input['dependencySnapshotId'],
  );
  const payload = validatePayload(c, input['payload']);

  if (
    c.errors.length > 0 ||
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    subjectId === undefined ||
    approvalRef === undefined ||
    authorizationPolicyRevisionId === undefined ||
    approvalDecisionEvidence === undefined ||
    dependencySnapshotId === undefined ||
    payload === undefined
  ) {
    if (c.errors.length === 0) {
      c.add('$', 'request is incomplete');
    }
    throw new HandlerError(
      'INVALID_REQUEST',
      400,
      'request failed validation against mold.correctMaintenanceRecord request schema',
      c.errors,
    );
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    subjectId,
    approvalRef,
    authorizationPolicyRevisionId,
    approvalDecisionEvidence,
    dependencySnapshotId,
    payload,
  };
}

/* ===================================================================== */
/* 4. Deterministic helpers                                              */
/* ===================================================================== */

function stableStringify(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      parts.push(`${JSON.stringify(key)}:${stableStringify(obj[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function digestOfRequest(request: CorrectMaintenanceRecordRequest): string {
  return sha256Hex(stableStringify(request));
}

function uuidFromSeed(seed: string): string {
  const hex = sha256Hex(seed);
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function incrementVersion(version: string): string {
  return (BigInt(version) + 1n).toString();
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  const withMicros = iso.replace(/\.(\d{3})Z$/, '.$1000Z');
  if (!COMPLETED_AT_PATTERN.test(withMicros)) {
    throw new Error(`cannot format completion timestamp: ${iso}`);
  }
  return withMicros;
}

function buildCompletedResponse(
  request: CorrectMaintenanceRecordRequest,
  requestDigest: string,
  completedAt: string,
): CorrectMaintenanceRecordResponse {
  const receiptId = uuidFromSeed(
    `${COMMAND_CODE}:receipt:${request.idempotencyKey}:${requestDigest}`,
  );
  const executionId = uuidFromSeed(`${COMMAND_CODE}:execution:${requestDigest}`);
  const startedAt = request.payload.plannedStartAt ?? completedAt;

  return {
    schemaVersion: SCHEMA_VERSION,
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      completedAt,
      replayed: false,
    },
    result: {
      kind: 'record_corrected',
      request: {
        id: request.payload.request.id,
        version: incrementVersion(request.payload.request.expectedVersion),
        moldId: request.payload.mold.id,
        requestState: 'completed',
        maintenanceKind: request.payload.maintenanceKind ?? 'repair',
        plannedStartAt: request.payload.plannedStartAt ?? null,
        plannedFinishAt: request.payload.plannedFinishAt ?? null,
        requestDocument: request.payload.sourceCapture,
        currentApprovalBindingId: null,
      },
      execution: {
        id: executionId,
        version: incrementVersion(request.payload.maintenance.expectedVersion),
        requestId: request.payload.request.id,
        moldId: request.payload.mold.id,
        status: 'completed',
        startedAt,
        finishedAt: completedAt,
      },
    },
  };
}

/* ===================================================================== */
/* 5. Repo (data access)                                                 */
/* ===================================================================== */

export interface ReceiptRecord {
  idempotencyKey: string;
  requestDigest: string;
  completedAt: string;
  response: CorrectMaintenanceRecordResponse;
}

export interface CorrectMaintenanceRecordRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | undefined>;
  save(record: ReceiptRecord): Promise<void>;
}

export class InMemoryCorrectMaintenanceRecordRepo implements CorrectMaintenanceRecordRepo {
  private readonly records = new Map<string, ReceiptRecord>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | undefined> {
    return this.records.get(idempotencyKey);
  }

  async save(record: ReceiptRecord): Promise<void> {
    this.records.set(record.idempotencyKey, record);
  }

  get size(): number {
    return this.records.size;
  }
}

/* ===================================================================== */
/* 6. Service (business logic)                                           */
/* ===================================================================== */

export interface CorrectMaintenanceRecordServiceDeps {
  repo: CorrectMaintenanceRecordRepo;
  now?: () => Date;
}

export class CorrectMaintenanceRecordService {
  private readonly repo: CorrectMaintenanceRecordRepo;
  private readonly now: () => Date;

  constructor(deps: CorrectMaintenanceRecordServiceDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
  }

  async execute(input: unknown): Promise<CorrectMaintenanceRecordResponse> {
    const request = validateCorrectMaintenanceRecordRequest(input);
    const requestDigest = digestOfRequest(request);

    const existing = await this.repo.findByIdempotencyKey(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestDigest === requestDigest) {
        return existing.response;
      }
      throw new HandlerError(
        'IDEMPOTENCY_KEY_CONFLICT',
        409,
        `idempotencyKey "${request.idempotencyKey}" was already used with a different request payload`,
        [{ path: 'idempotencyKey', message: 'already used with a different request digest' }],
      );
    }

    const completedAt = formatCompletedAt(this.now());
    const response = buildCompletedResponse(request, requestDigest, completedAt);

    await this.repo.save({
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      completedAt,
      response,
    });

    return response;
  }
}

/* ===================================================================== */
/* 7. Handler (input validation orchestration + HTTP mapping)            */
/* ===================================================================== */

export interface HandlerErrorBody {
  error: {
    code: ErrorCode | 'INTERNAL_ERROR';
    message: string;
    details: FieldError[];
  };
}

export interface HandlerSuccessResponse {
  status: 200;
  body: CorrectMaintenanceRecordResponse;
}

export interface HandlerErrorResponse {
  status: 400 | 409 | 500;
  body: HandlerErrorBody;
}

export type HandlerResponse = HandlerSuccessResponse | HandlerErrorResponse;

export interface HandlerDeps {
  repo?: CorrectMaintenanceRecordRepo;
  now?: () => Date;
}

const defaultRepo: CorrectMaintenanceRecordRepo = new InMemoryCorrectMaintenanceRecordRepo();

export async function handler(input: unknown, deps: HandlerDeps = {}): Promise<HandlerResponse> {
  const repo = deps.repo ?? defaultRepo;
  const serviceDeps: CorrectMaintenanceRecordServiceDeps =
    deps.now === undefined ? { repo } : { repo, now: deps.now };
  const service = new CorrectMaintenanceRecordService(serviceDeps);

  try {
    const body = await service.execute(input);
    return { status: 200, body };
  } catch (error) {
    if (error instanceof HandlerError) {
      return {
        status: error.httpStatus,
        body: {
          error: {
            code: error.code,
            message: error.message,
            details: error.details,
          },
        },
      };
    }
    const message = error instanceof Error ? error.message : 'unknown error';
    return {
      status: 500,
      body: {
        error: {
          code: 'INTERNAL_ERROR',
          message: `unexpected failure while correcting maintenance record: ${message}`,
          details: [],
        },
      },
    };
  }
}

export default handler;
