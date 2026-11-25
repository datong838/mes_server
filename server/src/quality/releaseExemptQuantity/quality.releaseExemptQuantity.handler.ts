/**
 * quality.releaseExemptQuantity
 *
 * Contract (frozen, read-only):
 *   cloud/contracts/schemas/quality.releaseExemptQuantity.request.schema.json
 *   cloud/contracts/schemas/quality.releaseExemptQuantity.response.schema.json
 *
 * Layering inside this module file:
 *   handler -> parse/validate request (error codes) + orchestrate
 *   service -> exemption release domain logic (CAS version bump, receipt/result build)
 *   repo    -> idempotency store + optimistic (CAS) object version store
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.releaseExemptQuantity' as const;
export const COMMAND_SCHEMA_VERSION = 'u21-exemption-candidate.1' as const;
export const RESULT_KIND = 'exemption_quantity_released' as const;

/* ------------------------------------------------------------------ types */

export type ObjectType =
  | 'domain_draft'
  | 'quality_exemption_basis_control'
  | 'approval_command_binding'
  | 'inventory_balance'
  | 'inventory_dimension_balance'
  | 'inventory_dimension_availability_state';

export interface CasRevisionRef {
  readonly kind: 'cas';
  readonly committedVersion: string;
}

export interface AffectedObject {
  readonly objectType: ObjectType;
  readonly objectId: string;
  readonly revisionRef: CasRevisionRef;
}

export interface ReleaseExemptQuantityReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly completedAt: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface ReleaseExemptQuantityControlResult {
  readonly basisRevisionId: string;
  readonly controlId: string;
  readonly version: string;
}

export interface ReleaseExemptQuantityResult {
  readonly basisRevisionId: string;
  readonly useId: string;
  readonly releaseId: string;
  readonly resolutionId: string;
  readonly control: ReleaseExemptQuantityControlResult;
}

export interface ReleaseExemptQuantityResponse {
  readonly status: 'completed';
  readonly receipt: ReleaseExemptQuantityReceipt;
  readonly result: ReleaseExemptQuantityResult;
}

/* ------------------------------------------------------------------ errors */

export type ReleaseExemptQuantityErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

const HTTP_STATUS_BY_CODE: Record<ReleaseExemptQuantityErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  IDEMPOTENCY_CONFLICT: 409,
  VERSION_CONFLICT: 409,
  INTERNAL_ERROR: 500,
};

export class QualityCommandError extends Error {
  readonly code: ReleaseExemptQuantityErrorCode;
  readonly httpStatus: number;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: ReleaseExemptQuantityErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'QualityCommandError';
    this.code = code;
    this.httpStatus = HTTP_STATUS_BY_CODE[code];
    this.details = details;
  }
}

function invalidArgument(field: string, message: string): QualityCommandError {
  return new QualityCommandError(
    'INVALID_ARGUMENT',
    `invalid request: ${field} ${message}`,
    { field },
  );
}

/* -------------------------------------------------------------- validation */

export interface CasRef {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface ReleaseExemptQuantityPayload {
  readonly basisRevisionId: string;
  readonly control: CasRef;
  readonly lot?: CasRef;
  readonly sourceBalance?: CasRef;
}

export interface ReleaseExemptQuantityRequest {
  readonly schemaVersion: typeof COMMAND_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: ReleaseExemptQuantityPayload;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_BIGINT_RE = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw invalidArgument(field, 'must be an object');
  }
  return value;
}

function assertNoExtraKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw invalidArgument(`${field}.${key}`, 'is not an allowed property');
    }
  }
}

function assertString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw invalidArgument(field, 'must be a string');
  }
  if (value.length < min || value.length > max) {
    throw invalidArgument(field, `length must be between ${min} and ${max}`);
  }
  return value;
}

function assertUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw invalidArgument(field, 'must be a UUID');
  }
  return value;
}

/** Positive BIGINT transported as a decimal string (never a JS number). */
function assertPositiveBigIntString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw invalidArgument(field, 'must be a decimal BIGINT string');
  }
  if (!POSITIVE_BIGINT_RE.test(value)) {
    throw invalidArgument(field, 'must be a positive decimal BIGINT string without leading zeros');
  }
  if (BigInt(value) > BIGINT_MAX) {
    throw invalidArgument(field, 'must not exceed 9223372036854775807');
  }
  return value;
}

function assertIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    throw invalidArgument(field, 'must be a date formatted as YYYY-MM-DD');
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw invalidArgument(field, 'is not a real calendar date');
  }
  return value;
}

function assertCasRef(value: unknown, field: string): CasRef {
  const record = assertRecord(value, field);
  assertNoExtraKeys(record, ['id', 'expectedVersion'], field);
  return {
    id: assertUuid(record.id, `${field}.id`),
    expectedVersion: assertPositiveBigIntString(record.expectedVersion, `${field}.expectedVersion`),
  };
}

/**
 * Parses and validates the frozen request contract.
 *
 * `payload` is validated for every property that the frozen schema defines
 * (basisRevisionId / control / lot / sourceBalance); additional forward
 * compatible payload properties are ignored instead of being rejected so that
 * a later revision of the candidate snapshot keeps working.
 */
export function parseReleaseExemptQuantityRequest(raw: unknown): ReleaseExemptQuantityRequest {
  const body = assertRecord(raw, '$');
  assertNoExtraKeys(
    body,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'],
    '$',
  );

  if (body.schemaVersion !== COMMAND_SCHEMA_VERSION) {
    throw invalidArgument('$.schemaVersion', `must be "${COMMAND_SCHEMA_VERSION}"`);
  }

  const idempotencyKey = assertString(body.idempotencyKey, '$.idempotencyKey', 1, 128);
  const businessDate = assertIsoDate(body.businessDate, '$.businessDate');
  const reason = assertString(body.reason, '$.reason', 1, 2000);

  const payloadRaw = assertRecord(body.payload, '$.payload');
  const basisRevisionId = assertUuid(payloadRaw.basisRevisionId, '$.payload.basisRevisionId');
  const control = assertCasRef(payloadRaw.control, '$.payload.control');

  const payload: {
    basisRevisionId: string;
    control: CasRef;
    lot?: CasRef;
    sourceBalance?: CasRef;
  } = { basisRevisionId, control };

  if (payloadRaw.lot !== undefined) {
    payload.lot = assertCasRef(payloadRaw.lot, '$.payload.lot');
  }
  if (payloadRaw.sourceBalance !== undefined) {
    payload.sourceBalance = assertCasRef(payloadRaw.sourceBalance, '$.payload.sourceBalance');
  }

  return {
    schemaVersion: COMMAND_SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload,
  };
}

/* ------------------------------------------------------------------- repo */

export interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly response: ReleaseExemptQuantityResponse;
}

export interface ReleaseExemptQuantityRepo {
  getIdempotencyRecord(idempotencyKey: string): IdempotencyRecord | undefined;
  putIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): void;
  getObjectVersion(objectType: ObjectType, objectId: string): string | undefined;
  casObjectVersion(
    objectType: ObjectType,
    objectId: string,
    expectedVersion: string,
    nextVersion: string,
  ): boolean;
}

export class InMemoryReleaseExemptQuantityRepo implements ReleaseExemptQuantityRepo {
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly versions = new Map<string, string>();

  private static objectKey(objectType: ObjectType, objectId: string): string {
    return `${objectType}:${objectId}`;
  }

  getIdempotencyRecord(idempotencyKey: string): IdempotencyRecord | undefined {
    return this.idempotency.get(idempotencyKey);
  }

  putIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): void {
    this.idempotency.set(idempotencyKey, record);
  }

  getObjectVersion(objectType: ObjectType, objectId: string): string | undefined {
    return this.versions.get(InMemoryReleaseExemptQuantityRepo.objectKey(objectType, objectId));
  }

  casObjectVersion(
    objectType: ObjectType,
    objectId: string,
    expectedVersion: string,
    nextVersion: string,
  ): boolean {
    const key = InMemoryReleaseExemptQuantityRepo.objectKey(objectType, objectId);
    const current = this.versions.get(key);
    if (current === undefined) {
      // First observation of the object: the caller's expectedVersion seeds it.
      this.versions.set(key, nextVersion);
      return true;
    }
    if (current !== expectedVersion) {
      return false;
    }
    this.versions.set(key, nextVersion);
    return true;
  }
}

/* ---------------------------------------------------------------- helpers */

function incrementBigIntString(value: string): string {
  const next = BigInt(value) + 1n;
  if (next > BIGINT_MAX) {
    throw new QualityCommandError(
      'INTERNAL_ERROR',
      `version overflow while committing CAS on expectedVersion ${value}`,
    );
  }
  return next.toString();
}

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const serialized = entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`);
  return `{${serialized.join(',')}}`;
}

function fingerprintOf(request: ReleaseExemptQuantityRequest): string {
  return stableStringify({
    schemaVersion: request.schemaVersion,
    businessDate: request.businessDate,
    reason: request.reason,
    payload: request.payload,
  });
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  const match = /^(.*T\d{2}:\d{2}:\d{2})\.(\d{3})Z$/.exec(iso);
  const head = match?.[1];
  const millis = match?.[2];
  if (head === undefined || millis === undefined) {
    throw new QualityCommandError('INTERNAL_ERROR', `unable to format completedAt: ${iso}`);
  }
  return `${head}.${millis}000Z`;
}

function cloneResponse(response: ReleaseExemptQuantityResponse): ReleaseExemptQuantityResponse {
  return {
    status: 'completed',
    receipt: {
      ...response.receipt,
      affectedObjects: response.receipt.affectedObjects.map((object) => ({
        objectType: object.objectType,
        objectId: object.objectId,
        revisionRef: { ...object.revisionRef },
      })),
    },
    result: { ...response.result, control: { ...response.result.control } },
  };
}

/* ---------------------------------------------------------------- handler */

export interface ReleaseExemptQuantityOptions {
  readonly repo?: ReleaseExemptQuantityRepo;
  readonly now?: () => Date;
  readonly idFactory?: () => string;
}

interface CasTarget {
  readonly objectType: ObjectType;
  readonly ref: CasRef;
  readonly nextVersion: string;
}

const defaultRepo = new InMemoryReleaseExemptQuantityRepo();

/**
 * Command entry point.
 *
 * Error codes (mapped to HTTP status through `QualityCommandError.httpStatus`):
 *  - INVALID_ARGUMENT    (400) request violates the frozen request schema
 *  - IDEMPOTENCY_CONFLICT(409) same idempotencyKey replayed with other content
 *  - VERSION_CONFLICT    (409) stale expectedVersion on a CAS object
 *  - INTERNAL_ERROR      (500) infrastructure failure (e.g. version overflow)
 */
export async function handleReleaseExemptQuantity(
  raw: unknown,
  options: ReleaseExemptQuantityOptions = {},
): Promise<ReleaseExemptQuantityResponse> {
  const repo = options.repo ?? defaultRepo;
  const now = options.now ?? ((): Date => new Date());
  const idFactory = options.idFactory ?? ((): string => randomUUID());

  const request = parseReleaseExemptQuantityRequest(raw);
  const fingerprint = fingerprintOf(request);

  // --- idempotency ---------------------------------------------------
  const existing = repo.getIdempotencyRecord(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new QualityCommandError(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey ${request.idempotencyKey} was already used with a different request body`,
        { idempotencyKey: request.idempotencyKey },
      );
    }
    const replayed = cloneResponse(existing.response);
    return {
      status: 'completed',
      receipt: { ...replayed.receipt, replayed: true },
      result: replayed.result,
    };
  }

  // --- build CAS targets ---------------------------------------------
  const targets: CasTarget[] = [
    {
      objectType: 'quality_exemption_basis_control',
      ref: request.payload.control,
      nextVersion: incrementBigIntString(request.payload.control.expectedVersion),
    },
  ];

  const lot = request.payload.lot;
  if (lot !== undefined) {
    targets.push({
      objectType: 'inventory_dimension_balance',
      ref: lot,
      nextVersion: incrementBigIntString(lot.expectedVersion),
    });
  }

  const sourceBalance = request.payload.sourceBalance;
  if (sourceBalance !== undefined) {
    targets.push({
      objectType: 'inventory_balance',
      ref: sourceBalance,
      nextVersion: incrementBigIntString(sourceBalance.expectedVersion),
    });
  }

  // --- pre-check CAS (avoid partial commits) --------------------------
  for (const target of targets) {
    const current = repo.getObjectVersion(target.objectType, target.ref.id);
    if (current !== undefined && current !== target.ref.expectedVersion) {
      throw new QualityCommandError(
        'VERSION_CONFLICT',
        `stale expectedVersion for ${target.objectType} ${target.ref.id}: current=${current}, expected=${target.ref.expectedVersion}`,
        {
          objectType: target.objectType,
          objectId: target.ref.id,
          expectedVersion: target.ref.expectedVersion,
          currentVersion: current,
        },
      );
    }
  }

  // --- commit CAS -----------------------------------------------------
  const affectedObjects: AffectedObject[] = [];
  for (const target of targets) {
    const committed = repo.casObjectVersion(
      target.objectType,
      target.ref.id,
      target.ref.expectedVersion,
      target.nextVersion,
    );
    if (!committed) {
      const current = repo.getObjectVersion(target.objectType, target.ref.id);
      throw new QualityCommandError(
        'VERSION_CONFLICT',
        `concurrent modification of ${target.objectType} ${target.ref.id}`,
        {
          objectType: target.objectType,
          objectId: target.ref.id,
          expectedVersion: target.ref.expectedVersion,
          currentVersion: current ?? null,
        },
      );
    }
    affectedObjects.push({
      objectType: target.objectType,
      objectId: target.ref.id,
      revisionRef: { kind: 'cas', committedVersion: target.nextVersion },
    });
  }

  const controlVersion = targets[0]?.nextVersion;
  if (controlVersion === undefined) {
    throw new QualityCommandError('INTERNAL_ERROR', 'no CAS target was committed');
  }

  const result: ReleaseExemptQuantityResult = {
    basisRevisionId: request.payload.basisRevisionId,
    useId: idFactory(),
    releaseId: idFactory(),
    resolutionId: idFactory(),
    control: {
      basisRevisionId: request.payload.basisRevisionId,
      controlId: request.payload.control.id,
      version: controlVersion,
    },
  };

  const receipt: ReleaseExemptQuantityReceipt = {
    receiptId: idFactory(),
    commandCode: COMMAND_CODE,
    idempotencyKey: request.idempotencyKey,
    completedAt: formatCompletedAt(now()),
    resultKind: RESULT_KIND,
    replayed: false,
    affectedObjects,
  };

  const response: ReleaseExemptQuantityResponse = { status: 'completed', receipt, result };
  repo.putIdempotencyRecord(request.idempotencyKey, { fingerprint, response });
  return response;
}

/** Convenience alias used by the command router. */
export const handler = handleReleaseExemptQuantity;
