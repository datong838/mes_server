import { createHash } from 'node:crypto';

export const COMMAND_CODE = 'mold.createMaintenanceRequest' as const;
export const SCHEMA_VERSION = 'u22-mold-maintenance.design.2' as const;
export const MAX_VERSION = 9223372036854775807n;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const CALENDAR_DATE_PATTERN = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const DATE_TIME_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]{0,18}$/;

export type MaintenanceKind = 'repair' | 'service' | 'clean';
export type MoldStatus = 'ready' | 'in_use' | 'repair' | 'retired';

export type ErrorCode =
  | 'E_INVALID_ARGUMENT'
  | 'E_MOLD_NOT_FOUND'
  | 'E_VERSION_CONFLICT'
  | 'E_IDEMPOTENCY_CONFLICT';

export class MoldCommandError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: ErrorCode,
    httpStatus: number,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'MoldCommandError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = Object.freeze({ ...details });
  }
}

export class DuplicateIdempotencyKeyError extends Error {
  constructor(idempotencyKey: string) {
    super(`idempotency key already stored: ${idempotencyKey}`);
    this.name = 'DuplicateIdempotencyKeyError';
  }
}

export interface DocumentRevision {
  readonly schemaRevisionId: string;
  readonly documentRevisionId: string;
  readonly digest: string;
}

export interface CreateMaintenanceRequestBody {
  readonly maintenanceKind: MaintenanceKind;
  readonly kindDefinition: DocumentRevision;
  readonly plannedStartAt: string | null;
  readonly plannedFinishAt: string | null;
}

export interface ParsedRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly subjectId: string;
  readonly approvalRef: string | null;
  readonly authorizationPolicyRevisionId: string;
  readonly approvalDecisionEvidence: DocumentRevision;
  readonly dependencySnapshotId: string;
  readonly payload: {
    readonly mold: { readonly id: string; readonly expectedVersion: string };
    readonly maintenancePolicyRevisionId: string;
    readonly sourceCapture: DocumentRevision;
    readonly sourceSetDigest: string;
    readonly sourceEvent: { readonly namespace: string; readonly key: string };
    readonly body: CreateMaintenanceRequestBody;
  };
}

export interface CreateMaintenanceRequestResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly status: 'completed';
  readonly receipt: {
    readonly receiptId: string;
    readonly commandCode: typeof COMMAND_CODE;
    readonly idempotencyKey: string;
    readonly requestDigest: string;
    readonly completedAt: string;
    readonly replayed: false;
  };
  readonly result: {
    readonly kind: 'request_created';
    readonly request: {
      readonly id: string;
      readonly version: string;
      readonly moldId: string;
      readonly requestState: 'draft';
      readonly maintenanceKind: MaintenanceKind;
      readonly plannedStartAt: string | null;
      readonly plannedFinishAt: string | null;
      readonly requestDocument: DocumentRevision;
      readonly currentApprovalBindingId: string | null;
    };
    readonly execution: null;
    readonly mold: {
      readonly id: string;
      readonly version: string;
      readonly status: MoldStatus;
      readonly technicalEligibility: 'unchanged';
      readonly subjectId: string;
    };
  };
}

export interface MoldRecord {
  readonly id: string;
  readonly version: string;
  readonly status: MoldStatus;
  readonly subjectId: string;
}

export interface MoldRepository {
  findById(id: string): Promise<MoldRecord | null>;
}

export interface ReceiptRecord {
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly response: CreateMaintenanceRequestResponse;
}

export interface ReceiptStore {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null>;
  insert(record: ReceiptRecord): Promise<void>;
}

export interface HandlerDeps {
  readonly molds: MoldRepository;
  readonly receipts: ReceiptStore;
  readonly clock: () => Date;
}

/* ------------------------------------------------------------------------- */
/* validation helpers                                                        */
/* ------------------------------------------------------------------------- */

function fail(path: string, message: string): never {
  throw new MoldCommandError('E_INVALID_ARGUMENT', 400, `${path} ${message}`, { path });
}

function expectObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function expectString(value: unknown, path: string, minLength = 1, maxLength = 4096): string {
  if (typeof value !== 'string') {
    fail(path, 'must be a string');
  }
  if (value.length < minLength) {
    fail(path, `must contain at least ${minLength} character(s)`);
  }
  if (value.length > maxLength) {
    fail(path, `must contain at most ${maxLength} character(s)`);
  }
  return value;
}

function expectUuid(value: unknown, path: string): string {
  const raw = expectString(value, path, 36, 36);
  if (!UUID_PATTERN.test(raw)) {
    fail(path, 'must be a UUID');
  }
  return raw.toLowerCase();
}

function expectNullableUuid(value: unknown, path: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return expectUuid(value, path);
}

function expectDigest(value: unknown, path: string): string {
  const raw = expectString(value, path, 64, 64);
  if (!DIGEST_PATTERN.test(raw)) {
    fail(path, 'must be a lowercase sha-256 hex digest');
  }
  return raw;
}

function expectCalendarDate(value: unknown, path: string): string {
  const raw = expectString(value, path, 10, 10);
  const match = CALENDAR_DATE_PATTERN.exec(raw);
  if (match === null) {
    fail(path, 'must be an ISO calendar date (YYYY-MM-DD)');
  }
  const year = Number(match[1] ?? '');
  const month = Number(match[2] ?? '');
  const day = Number(match[3] ?? '');
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    fail(path, 'is not a valid calendar date');
  }
  return raw;
}

function expectDateTimeOrNull(value: unknown, path: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const raw = expectString(value, path, 20, 64);
  if (!DATE_TIME_PATTERN.test(raw)) {
    fail(path, 'must be an RFC 3339 date-time with an explicit offset');
  }
  if (Number.isNaN(Date.parse(raw))) {
    fail(path, 'must be a valid instant');
  }
  return raw;
}

function expectPositiveIntegerString(value: unknown, path: string): string {
  const raw = expectString(value, path, 1, 19);
  if (!POSITIVE_INTEGER_PATTERN.test(raw)) {
    fail(path, 'must be a positive integer string without leading zeros');
  }
  if (BigInt(raw) > MAX_VERSION) {
    fail(path, `must be <= ${MAX_VERSION.toString()}`);
  }
  return raw;
}

function parseDocumentRevision(value: unknown, path: string): DocumentRevision {
  const record = expectObject(value, path);
  return {
    schemaRevisionId: expectUuid(record['schemaRevisionId'], `${path}.schemaRevisionId`),
    documentRevisionId: expectUuid(record['documentRevisionId'], `${path}.documentRevisionId`),
    digest: expectDigest(record['digest'], `${path}.digest`),
  };
}

function parseBody(value: unknown, path: string): CreateMaintenanceRequestBody {
  const record = expectObject(value, path);
  const kindRaw = record['maintenanceKind'];
  if (kindRaw !== 'repair' && kindRaw !== 'service' && kindRaw !== 'clean') {
    fail(`${path}.maintenanceKind`, 'must be one of "repair" | "service" | "clean"');
  }
  const maintenanceKind = kindRaw as MaintenanceKind;
  const plannedStartAt = expectDateTimeOrNull(record['plannedStartAt'], `${path}.plannedStartAt`);
  const plannedFinishAt = expectDateTimeOrNull(record['plannedFinishAt'], `${path}.plannedFinishAt`);
  if (
    plannedStartAt !== null &&
    plannedFinishAt !== null &&
    Date.parse(plannedStartAt) >= Date.parse(plannedFinishAt)
  ) {
    fail(`${path}.plannedFinishAt`, 'must be later than plannedStartAt');
  }
  return {
    maintenanceKind,
    kindDefinition: parseDocumentRevision(record['kindDefinition'], `${path}.kindDefinition`),
    plannedStartAt,
    plannedFinishAt,
  };
}

export function parseRequest(rawInput: unknown): ParsedRequest {
  const root = expectObject(rawInput, 'request');

  const schemaVersion = root['schemaVersion'];
  if (schemaVersion !== SCHEMA_VERSION) {
    fail('request.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const payload = expectObject(root['payload'], 'request.payload');
  const mold = expectObject(payload['mold'], 'request.payload.mold');
  const sourceEvent = expectObject(payload['sourceEvent'], 'request.payload.sourceEvent');

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: expectString(root['idempotencyKey'], 'request.idempotencyKey', 1, 128),
    businessDate: expectCalendarDate(root['businessDate'], 'request.businessDate'),
    reason: expectString(root['reason'], 'request.reason', 1, 2000),
    subjectId: expectUuid(root['subjectId'], 'request.subjectId'),
    approvalRef: expectNullableUuid(root['approvalRef'], 'request.approvalRef'),
    authorizationPolicyRevisionId: expectUuid(
      root['authorizationPolicyRevisionId'],
      'request.authorizationPolicyRevisionId',
    ),
    approvalDecisionEvidence: parseDocumentRevision(
      root['approvalDecisionEvidence'],
      'request.approvalDecisionEvidence',
    ),
    dependencySnapshotId: expectUuid(root['dependencySnapshotId'], 'request.dependencySnapshotId'),
    payload: {
      mold: {
        id: expectUuid(mold['id'], 'request.payload.mold.id'),
        expectedVersion: expectPositiveIntegerString(
          mold['expectedVersion'],
          'request.payload.mold.expectedVersion',
        ),
      },
      maintenancePolicyRevisionId: expectUuid(
        payload['maintenancePolicyRevisionId'],
        'request.payload.maintenancePolicyRevisionId',
      ),
      sourceCapture: parseDocumentRevision(payload['sourceCapture'], 'request.payload.sourceCapture'),
      sourceSetDigest: expectDigest(payload['sourceSetDigest'], 'request.payload.sourceSetDigest'),
      sourceEvent: {
        namespace: expectString(
          sourceEvent['namespace'],
          'request.payload.sourceEvent.namespace',
          1,
          64,
        ),
        key: expectString(sourceEvent['key'], 'request.payload.sourceEvent.key', 1, 128),
      },
      body: parseBody(payload['body'], 'request.payload.body'),
    },
  };
}

/* ------------------------------------------------------------------------- */
/* deterministic digests / identifiers                                       */
/* ------------------------------------------------------------------------- */

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const members = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${members.join(',')}}`;
}

export function computeRequestDigest(request: ParsedRequest): string {
  return sha256Hex(canonicalize(request));
}

function deterministicUuid(seed: string): string {
  const hex = sha256Hex(seed);
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(
    17,
    20,
  )}-${hex.slice(20, 32)}`;
}

function formatInstant(instant: Date): string {
  const iso = instant.toISOString();
  const dot = iso.indexOf('.');
  const head = iso.slice(0, dot);
  const millis = iso.slice(dot + 1).replace('Z', '');
  return `${head}.${millis}000Z`;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/* ------------------------------------------------------------------------- */
/* repo layer (in-memory, injectable)                                        */
/* ------------------------------------------------------------------------- */

export class InMemoryMoldRepository implements MoldRepository {
  private readonly records = new Map<string, MoldRecord>();

  constructor(seed: readonly MoldRecord[] = []) {
    for (const record of seed) {
      this.records.set(record.id, { ...record });
    }
  }

  async findById(id: string): Promise<MoldRecord | null> {
    const record = this.records.get(id);
    return record === undefined ? null : { ...record };
  }
}

export class InMemoryReceiptStore implements ReceiptStore {
  private readonly records = new Map<string, ReceiptRecord>();

  get size(): number {
    return this.records.size;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<ReceiptRecord | null> {
    const record = this.records.get(idempotencyKey);
    return record === undefined ? null : clone(record);
  }

  async insert(record: ReceiptRecord): Promise<void> {
    if (this.records.has(record.idempotencyKey)) {
      throw new DuplicateIdempotencyKeyError(record.idempotencyKey);
    }
    this.records.set(record.idempotencyKey, clone(record));
  }
}

export function createInMemoryDeps(seedMolds: readonly MoldRecord[] = []): HandlerDeps {
  return {
    molds: new InMemoryMoldRepository(seedMolds),
    receipts: new InMemoryReceiptStore(),
    clock: () => new Date(),
  };
}

/* ------------------------------------------------------------------------- */
/* service layer                                                             */
/* ------------------------------------------------------------------------- */

function buildResponse(
  request: ParsedRequest,
  mold: MoldRecord,
  requestDigest: string,
  completedAt: Date,
): CreateMaintenanceRequestResponse {
  const requestDocument: DocumentRevision = {
    schemaRevisionId: deterministicUuid(`schema-revision:${SCHEMA_VERSION}:mold.maintenanceRequest`),
    documentRevisionId: deterministicUuid(`request-document:${requestDigest}`),
    digest: sha256Hex(`request-document:${requestDigest}`),
  };

  return {
    schemaVersion: SCHEMA_VERSION,
    status: 'completed',
    receipt: {
      receiptId: deterministicUuid(`receipt:${request.idempotencyKey}:${requestDigest}`),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      completedAt: formatInstant(completedAt),
      replayed: false,
    },
    result: {
      kind: 'request_created',
      request: {
        id: deterministicUuid(`maintenance-request:${requestDigest}`),
        version: '1',
        moldId: mold.id,
        requestState: 'draft',
        maintenanceKind: request.payload.body.maintenanceKind,
        plannedStartAt: request.payload.body.plannedStartAt,
        plannedFinishAt: request.payload.body.plannedFinishAt,
        requestDocument,
        currentApprovalBindingId: request.approvalRef,
      },
      execution: null,
      mold: {
        id: mold.id,
        version: mold.version,
        status: mold.status,
        technicalEligibility: 'unchanged',
        subjectId: mold.subjectId,
      },
    },
  };
}

function idempotencyConflict(idempotencyKey: string, storedDigest: string, incomingDigest: string): MoldCommandError {
  return new MoldCommandError(
    'E_IDEMPOTENCY_CONFLICT',
    409,
    `idempotencyKey ${idempotencyKey} was already used for a different request payload`,
    { idempotencyKey, storedDigest, incomingDigest },
  );
}

/* ------------------------------------------------------------------------- */
/* handler layer (validation + orchestration)                                */
/* ------------------------------------------------------------------------- */

export async function handleCreateMaintenanceRequest(
  rawInput: unknown,
  deps: HandlerDeps,
): Promise<CreateMaintenanceRequestResponse> {
  const request = parseRequest(rawInput);
  const requestDigest = computeRequestDigest(request);

  const stored = await deps.receipts.findByIdempotencyKey(request.idempotencyKey);
  if (stored !== null) {
    if (stored.requestDigest !== requestDigest) {
      throw idempotencyConflict(request.idempotencyKey, stored.requestDigest, requestDigest);
    }
    return clone(stored.response);
  }

  const mold = await deps.molds.findById(request.payload.mold.id);
  if (mold === null) {
    throw new MoldCommandError(
      'E_MOLD_NOT_FOUND',
      404,
      `mold ${request.payload.mold.id} was not found`,
      { moldId: request.payload.mold.id },
    );
  }
  if (mold.version !== request.payload.mold.expectedVersion) {
    throw new MoldCommandError(
      'E_VERSION_CONFLICT',
      409,
      `mold ${mold.id} is at version ${mold.version} but expectedVersion ${request.payload.mold.expectedVersion} was given`,
      {
        moldId: mold.id,
        actualVersion: mold.version,
        expectedVersion: request.payload.mold.expectedVersion,
      },
    );
  }

  const response = buildResponse(request, mold, requestDigest, deps.clock());

  try {
    await deps.receipts.insert({
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      response,
    });
  } catch (error) {
    if (error instanceof DuplicateIdempotencyKeyError) {
      const raced = await deps.receipts.findByIdempotencyKey(request.idempotencyKey);
      if (raced !== null) {
        if (raced.requestDigest !== requestDigest) {
          throw idempotencyConflict(request.idempotencyKey, raced.requestDigest, requestDigest);
        }
        return clone(raced.response);
      }
    }
    throw error;
  }

  return clone(response);
}

export default handleCreateMaintenanceRequest;
