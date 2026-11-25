import { createHash, randomUUID } from 'node:crypto';

export const MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION = 'u22-mold-maintenance.design.2' as const;
export const MOLD_CANCEL_MAINTENANCE_REQUEST_COMMAND_CODE = 'mold.cancelMaintenanceRequest' as const;

export type MoldCommandErrorCode = 'INVALID_ARGUMENT' | 'IDEMPOTENCY_CONFLICT' | 'VERSION_CONFLICT';

export class MoldCommandError extends Error {
  public readonly code: MoldCommandErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(code: MoldCommandErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MoldCommandError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface Evidence {
  schemaRevisionId: string;
  documentRevisionId: string;
  digest: string;
}

export type MaintenanceKind = 'repair' | 'service' | 'clean';
export type MoldStatus = 'ready' | 'in_use' | 'repair' | 'retired';

export interface CancelMaintenanceRequestInput {
  schemaVersion: typeof MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  subjectId: string;
  approvalRef: string | null;
  authorizationPolicyRevisionId: string;
  approvalDecisionEvidence: Evidence;
  dependencySnapshotId: string;
  payload: {
    mold: { id: string; expectedVersion: string };
    maintenancePolicyRevisionId: string;
    sourceCapture: Evidence;
    sourceSetDigest: string;
    sourceEvent: { namespace: string; key: string };
    request: { id: string; expectedVersion: string };
    absenceOfStartedEffectEvidence: Evidence;
    cancellationEvidence?: Evidence;
    maintenanceKind?: MaintenanceKind;
    plannedStartAt?: string | null;
    plannedFinishAt?: string | null;
  };
}

export interface CancelMaintenanceResponse {
  schemaVersion: typeof MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION;
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: typeof MOLD_CANCEL_MAINTENANCE_REQUEST_COMMAND_CODE;
    idempotencyKey: string;
    requestDigest: string;
    completedAt: string;
    replayed: false;
  };
  result: {
    kind: 'request_cancelled';
    request: {
      id: string;
      version: string;
      moldId: string;
      requestState: 'cancelled';
      maintenanceKind: MaintenanceKind;
      plannedStartAt: string | null;
      plannedFinishAt: string | null;
      requestDocument: Evidence;
      currentApprovalBindingId: string | null;
    };
    execution: null;
    mold: {
      id: string;
      version: string;
      status: MoldStatus;
      technicalEligibility: 'unchanged';
      subjectId: string;
    };
  };
}

interface ReceiptRecord {
  requestDigest: string;
  response: CancelMaintenanceResponse;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_64_PATTERN = /^[0-9a-f]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_INT64 = 9223372036854775807n;

const receiptStore = new Map<string, ReceiptRecord>();

function invalid(path: string, message: string): MoldCommandError {
  return new MoldCommandError('INVALID_ARGUMENT', `${path}: ${message}`, { path });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw invalid(path, 'must be an object');
  }
  return value;
}

function fieldRecord(obj: Record<string, unknown>, key: string, path: string): Record<string, unknown> {
  if (!(key in obj)) {
    throw invalid(`${path}.${key}`, 'is required');
  }
  return asRecord(obj[key], `${path}.${key}`);
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength?: number,
): string {
  const value = obj[key];
  if (typeof value !== 'string') {
    throw invalid(`${path}.${key}`, 'must be a string');
  }
  if (value.length < minLength) {
    throw invalid(`${path}.${key}`, `length must be at least ${minLength}`);
  }
  if (maxLength !== undefined && value.length > maxLength) {
    throw invalid(`${path}.${key}`, `length must be at most ${maxLength}`);
  }
  return value;
}

function readUuid(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path, 36, 36);
  if (!UUID_PATTERN.test(value)) {
    throw invalid(`${path}.${key}`, 'must be a UUID');
  }
  return value;
}

function readUuidOrNull(obj: Record<string, unknown>, key: string, path: string): string | null {
  if (!(key in obj)) {
    return null;
  }
  const value = obj[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid(`${path}.${key}`, 'must be a UUID or null');
  }
  return value;
}

function readEvidence(obj: Record<string, unknown>, key: string, path: string): Evidence {
  const evidenceRecord = fieldRecord(obj, key, path);
  return {
    schemaRevisionId: readUuid(evidenceRecord, 'schemaRevisionId', `${path}.${key}`),
    documentRevisionId: readUuid(evidenceRecord, 'documentRevisionId', `${path}.${key}`),
    digest: readHex64(evidenceRecord, 'digest', `${path}.${key}`),
  };
}

function readOptionalEvidence(obj: Record<string, unknown>, key: string, path: string): Evidence | undefined {
  if (!(key in obj)) {
    return undefined;
  }
  return readEvidence(obj, key, path);
}

function readHex64(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path, 64, 64);
  if (!HEX_64_PATTERN.test(value)) {
    throw invalid(`${path}.${key}`, 'must be a 64 character lowercase hexadecimal digest');
  }
  return value;
}

function readVersion(obj: Record<string, unknown>, key: string, path: string): string {
  const value = readString(obj, key, path, 1, 19);
  if (!VERSION_PATTERN.test(value)) {
    throw invalid(`${path}.${key}`, 'must be a positive decimal integer string');
  }
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw invalid(`${path}.${key}`, 'must be a positive decimal integer string');
  }
  if (parsed > MAX_INT64) {
    throw invalid(`${path}.${key}`, 'must be less than or equal to 9223372036854775807');
  }
  return value;
}

function readOptionalMaintenanceKind(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): MaintenanceKind | undefined {
  if (!(key in obj) || obj[key] === undefined) {
    return undefined;
  }
  const value = obj[key];
  if (value === 'repair' || value === 'service' || value === 'clean') {
    return value;
  }
  throw invalid(`${path}.${key}`, 'must be one of repair, service, clean');
}

function readOptionalDateTimeOrNull(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | null | undefined {
  if (!(key in obj) || obj[key] === undefined) {
    return undefined;
  }
  const value = obj[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !DATE_TIME_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw invalid(`${path}.${key}`, 'must be an ISO date-time string or null');
  }
  return value;
}

function isValidDateString(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(timestamp)) {
    return false;
  }
  return new Date(timestamp).toISOString().slice(0, 10) === value;
}

export function validateCancelMaintenanceRequest(input: unknown): CancelMaintenanceRequestInput {
  const root = asRecord(input, 'request');

  const schemaVersion = root['schemaVersion'];
  if (schemaVersion !== MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION) {
    throw invalid(
      'request.schemaVersion',
      `must equal ${MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION}`,
    );
  }

  const idempotencyKey = readString(root, 'idempotencyKey', 'request', 1, 128);
  const businessDate = readString(root, 'businessDate', 'request', 10, 10);
  if (!isValidDateString(businessDate)) {
    throw invalid('request.businessDate', 'must be a real calendar date in YYYY-MM-DD format');
  }
  const reason = readString(root, 'reason', 'request', 1, 2000);
  const subjectId = readUuid(root, 'subjectId', 'request');
  const approvalRef = readUuidOrNull(root, 'approvalRef', 'request');
  const authorizationPolicyRevisionId = readUuid(root, 'authorizationPolicyRevisionId', 'request');
  const approvalDecisionEvidence = readEvidence(root, 'approvalDecisionEvidence', 'request');
  const dependencySnapshotId = readUuid(root, 'dependencySnapshotId', 'request');

  const payloadRecord = fieldRecord(root, 'payload', 'request');
  const moldRecord = fieldRecord(payloadRecord, 'mold', 'request.payload');
  const sourceEventRecord = fieldRecord(payloadRecord, 'sourceEvent', 'request.payload');
  const requestRecord = fieldRecord(payloadRecord, 'request', 'request.payload');

  const cancellationEvidence = readOptionalEvidence(
    payloadRecord,
    'cancellationEvidence',
    'request.payload',
  );
  const maintenanceKind = readOptionalMaintenanceKind(
    payloadRecord,
    'maintenanceKind',
    'request.payload',
  );
  const plannedStartAt = readOptionalDateTimeOrNull(
    payloadRecord,
    'plannedStartAt',
    'request.payload',
  );
  const plannedFinishAt = readOptionalDateTimeOrNull(
    payloadRecord,
    'plannedFinishAt',
    'request.payload',
  );

  const payload: CancelMaintenanceRequestInput['payload'] = {
    mold: {
      id: readUuid(moldRecord, 'id', 'request.payload.mold'),
      expectedVersion: readVersion(moldRecord, 'expectedVersion', 'request.payload.mold'),
    },
    maintenancePolicyRevisionId: readUuid(
      payloadRecord,
      'maintenancePolicyRevisionId',
      'request.payload',
    ),
    sourceCapture: readEvidence(payloadRecord, 'sourceCapture', 'request.payload'),
    sourceSetDigest: readHex64(payloadRecord, 'sourceSetDigest', 'request.payload'),
    sourceEvent: {
      namespace: readString(sourceEventRecord, 'namespace', 'request.payload.sourceEvent', 1, 64),
      key: readString(sourceEventRecord, 'key', 'request.payload.sourceEvent', 1, 128),
    },
    request: {
      id: readUuid(requestRecord, 'id', 'request.payload.request'),
      expectedVersion: readVersion(requestRecord, 'expectedVersion', 'request.payload.request'),
    },
    absenceOfStartedEffectEvidence: readEvidence(
      payloadRecord,
      'absenceOfStartedEffectEvidence',
      'request.payload',
    ),
  };

  if (cancellationEvidence !== undefined) {
    payload.cancellationEvidence = cancellationEvidence;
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

  return {
    schemaVersion: MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION,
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

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value.toString() : 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  return 'null';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function computeCancelMaintenanceRequestDigest(request: CancelMaintenanceRequestInput): string {
  return sha256Hex(canonicalize(request));
}

function incrementVersion(version: string, path: string): string {
  const next = BigInt(version) + 1n;
  if (next > MAX_INT64) {
    throw new MoldCommandError('VERSION_CONFLICT', `${path}: version overflow`, { path });
  }
  return next.toString();
}

function formatCompletedAt(date: Date): string {
  const iso = date.toISOString();
  return iso.replace(/\.(\d{3})Z$/, '.$1000Z');
}

function cloneResponse(response: CancelMaintenanceResponse): CancelMaintenanceResponse {
  const serialized = JSON.stringify(response);
  if (serialized === undefined) {
    throw new MoldCommandError('VERSION_CONFLICT', 'failed to serialize response');
  }
  return JSON.parse(serialized) as CancelMaintenanceResponse;
}

function buildResponse(
  request: CancelMaintenanceRequestInput,
  requestDigest: string,
): CancelMaintenanceResponse {
  const requestVersion = incrementVersion(
    request.payload.request.expectedVersion,
    'request.payload.request.expectedVersion',
  );
  const moldVersion = incrementVersion(
    request.payload.mold.expectedVersion,
    'request.payload.mold.expectedVersion',
  );

  return {
    schemaVersion: MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION,
    status: 'completed',
    receipt: {
      receiptId: randomUUID(),
      commandCode: MOLD_CANCEL_MAINTENANCE_REQUEST_COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      requestDigest,
      completedAt: formatCompletedAt(new Date()),
      replayed: false,
    },
    result: {
      kind: 'request_cancelled',
      request: {
        id: request.payload.request.id,
        version: requestVersion,
        moldId: request.payload.mold.id,
        requestState: 'cancelled',
        maintenanceKind: request.payload.maintenanceKind ?? 'repair',
        plannedStartAt: request.payload.plannedStartAt ?? null,
        plannedFinishAt: request.payload.plannedFinishAt ?? null,
        requestDocument: request.payload.sourceCapture,
        currentApprovalBindingId: request.approvalRef,
      },
      execution: null,
      mold: {
        id: request.payload.mold.id,
        version: moldVersion,
        status: 'ready',
        technicalEligibility: 'unchanged',
        subjectId: request.subjectId,
      },
    },
  };
}

export async function cancelMaintenanceRequest(input: unknown): Promise<CancelMaintenanceResponse> {
  const request = validateCancelMaintenanceRequest(input);
  const requestDigest = computeCancelMaintenanceRequestDigest(request);
  const existing = receiptStore.get(request.idempotencyKey);

  if (existing !== undefined) {
    if (existing.requestDigest !== requestDigest) {
      throw new MoldCommandError(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey ${request.idempotencyKey} was already used with a different request`, 
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return cloneResponse(existing.response);
  }

  const response = buildResponse(request, requestDigest);
  receiptStore.set(request.idempotencyKey, { requestDigest, response });
  return cloneResponse(response);
}

export function resetCancelMaintenanceRequestStore(): void {
  receiptStore.clear();
}

export const handler = cancelMaintenanceRequest;
export const cancelMaintenanceRequestHandler = cancelMaintenanceRequest;
export default cancelMaintenanceRequest;
