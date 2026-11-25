import { randomUUID } from 'node:crypto';

export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class ApiError extends Error {
  public readonly code: ApiErrorCode;
  public readonly status: number;
  public readonly details?: unknown;

  public constructor(code: ApiErrorCode, message: string, status: number, details?: unknown) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const DISPOSITIONS = ['accept', 'concession', 'rework', 'scrap', 'return_supplier'] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export const SCOPE_PURPOSES = ['specified_customer', 'specified_operation', 'scrap_disposal', 'supplier_return'] as const;
export type ScopePurpose = (typeof SCOPE_PURPOSES)[number];

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface ApproveDispositionReceipt {
  receiptId: string;
  commandCode: 'quality.approveDisposition';
  idempotencyKey: string;
  resultKind: 'approved';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface ApproveDispositionResponse {
  status: 'completed';
  receipt: ApproveDispositionReceipt;
  result: {
    nonconformanceId: string;
    dispositionDecisionId: string;
  };
}

export interface ValidatedApproveDispositionRequest {
  schemaVersion: 'u21-core.1';
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef: string;
  dependencySnapshotId: string;
  payload: {
    nonconformance: { id: string; expectedVersion: number };
    inspection: { id: string; expectedVersion: number };
    disposition: Disposition;
    quantity: { value: string; uomId: string };
    scope: {
      purpose: ScopePurpose;
      customerId?: string;
      workOperationId?: string;
      validUntil?: string;
      conditions: string;
    };
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const QUANTITY_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_QUANTITY_PATTERN = /^0(?:\.0{1,6})?$/;

function fail(path: string, message: string): never {
  throw new ApiError('VALIDATION_ERROR', `${path} ${message}`, 400, { path });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    fail(path, 'must be an object');
  }
  return value;
}

function assertNoExtraKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      fail(`${path}.${key}`, 'is not allowed');
    }
  }
}

function readString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = record[key];
  const fieldPath = `${path}.${key}`;
  if (typeof value !== 'string') {
    fail(fieldPath, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    fail(fieldPath, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function readUuid(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key];
  const fieldPath = `${path}.${key}`;
  if (typeof value !== 'string' || !isUuid(value)) {
    fail(fieldPath, 'must be a uuid');
  }
  return value;
}

function readOptionalUuid(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  const fieldPath = `${path}.${key}`;
  if (typeof value !== 'string' || !isUuid(value)) {
    fail(fieldPath, 'must be a uuid');
  }
  return value;
}

function readEnum<T extends string>(
  record: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const value = record[key];
  const fieldPath = `${path}.${key}`;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(fieldPath, `must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function readVersion(record: Record<string, unknown>, key: string, path: string): number {
  const value = record[key];
  const fieldPath = `${path}.${key}`;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(fieldPath, 'must be an integer greater than or equal to 1');
  }
  return value;
}

function isBusinessDate(value: string): boolean {
  const match = BUSINESS_DATE_PATTERN.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function readBusinessDate(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key];
  const fieldPath = `${path}.${key}`;
  if (typeof value !== 'string' || !isBusinessDate(value)) {
    fail(fieldPath, 'must be a valid date in YYYY-MM-DD format');
  }
  return value;
}

function isDateTime(value: string): boolean {
  if (!DATE_TIME_PATTERN.test(value)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function readOptionalDateTime(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  const fieldPath = `${path}.${key}`;
  if (typeof value !== 'string' || !isDateTime(value)) {
    fail(fieldPath, 'must be a valid date-time ending with Z or an offset');
  }
  return value;
}

function isPositiveQuantity(value: string): boolean {
  return QUANTITY_PATTERN.test(value) && !ZERO_QUANTITY_PATTERN.test(value);
}

export function validateApproveDispositionRequest(input: unknown): ValidatedApproveDispositionRequest {
  const root = asObject(input, 'request');
  assertNoExtraKeys(
    root,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'approvalRef', 'dependencySnapshotId', 'payload'],
    'request',
  );

  if (root.schemaVersion !== 'u21-core.1') {
    fail('request.schemaVersion', 'must equal "u21-core.1"');
  }

  const idempotencyKey = readString(root, 'idempotencyKey', 'request', 1, 128);
  const businessDate = readBusinessDate(root, 'businessDate', 'request');
  const reason = readString(root, 'reason', 'request', 1, 2000);
  const approvalRef = readUuid(root, 'approvalRef', 'request');
  const dependencySnapshotId = readUuid(root, 'dependencySnapshotId', 'request');

  const payloadRaw = asObject(root.payload, 'request.payload');
  assertNoExtraKeys(payloadRaw, ['nonconformance', 'inspection', 'disposition', 'quantity', 'scope'], 'request.payload');

  const nonconformanceRaw = asObject(payloadRaw.nonconformance, 'request.payload.nonconformance');
  assertNoExtraKeys(nonconformanceRaw, ['id', 'expectedVersion'], 'request.payload.nonconformance');
  const nonconformance = {
    id: readUuid(nonconformanceRaw, 'id', 'request.payload.nonconformance'),
    expectedVersion: readVersion(nonconformanceRaw, 'expectedVersion', 'request.payload.nonconformance'),
  };

  const inspectionRaw = asObject(payloadRaw.inspection, 'request.payload.inspection');
  assertNoExtraKeys(inspectionRaw, ['id', 'expectedVersion'], 'request.payload.inspection');
  const inspection = {
    id: readUuid(inspectionRaw, 'id', 'request.payload.inspection'),
    expectedVersion: readVersion(inspectionRaw, 'expectedVersion', 'request.payload.inspection'),
  };

  const disposition = readEnum(payloadRaw, 'disposition', 'request.payload', DISPOSITIONS);

  const quantityRaw = asObject(payloadRaw.quantity, 'request.payload.quantity');
  assertNoExtraKeys(quantityRaw, ['value', 'uomId'], 'request.payload.quantity');
  const quantityValue = readString(quantityRaw, 'value', 'request.payload.quantity', 1, 32);
  if (!isPositiveQuantity(quantityValue)) {
    fail(
      'request.payload.quantity.value',
      'must be a positive decimal with at most 14 integer digits and 6 fractional digits',
    );
  }
  const uomId = readUuid(quantityRaw, 'uomId', 'request.payload.quantity');

  const scopeRaw = asObject(payloadRaw.scope, 'request.payload.scope');
  assertNoExtraKeys(
    scopeRaw,
    ['purpose', 'customerId', 'workOperationId', 'validUntil', 'conditions'],
    'request.payload.scope',
  );

  const purpose = readEnum(scopeRaw, 'purpose', 'request.payload.scope', SCOPE_PURPOSES);
  const customerId = readOptionalUuid(scopeRaw, 'customerId', 'request.payload.scope');
  const workOperationId = readOptionalUuid(scopeRaw, 'workOperationId', 'request.payload.scope');
  const validUntil = readOptionalDateTime(scopeRaw, 'validUntil', 'request.payload.scope');
  const conditions = readString(scopeRaw, 'conditions', 'request.payload.scope', 1, 2000);

  if (purpose === 'specified_customer') {
    if (customerId === undefined) {
      fail('request.payload.scope.customerId', 'is required when purpose is specified_customer');
    }
    if (workOperationId !== undefined) {
      fail('request.payload.scope.workOperationId', 'must not be provided when purpose is specified_customer');
    }
  } else if (purpose === 'specified_operation') {
    if (workOperationId === undefined) {
      fail('request.payload.scope.workOperationId', 'is required when purpose is specified_operation');
    }
    if (customerId !== undefined) {
      fail('request.payload.scope.customerId', 'must not be provided when purpose is specified_operation');
    }
  } else {
    if (customerId !== undefined) {
      fail('request.payload.scope.customerId', `must not be provided when purpose is ${purpose}`);
    }
    if (workOperationId !== undefined) {
      fail('request.payload.scope.workOperationId', `must not be provided when purpose is ${purpose}`);
    }
  }

  const scope: ValidatedApproveDispositionRequest['payload']['scope'] = {
    purpose,
    conditions,
  };
  if (customerId !== undefined) {
    scope.customerId = customerId;
  }
  if (workOperationId !== undefined) {
    scope.workOperationId = workOperationId;
  }
  if (validUntil !== undefined) {
    scope.validUntil = validUntil;
  }

  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey,
    businessDate,
    reason,
    approvalRef,
    dependencySnapshotId,
    payload: {
      nonconformance,
      inspection,
      disposition,
      quantity: {
        value: quantityValue,
        uomId,
      },
      scope,
    },
  };
}

export interface StoredCommand {
  fingerprint: string;
  response: ApproveDispositionResponse;
}

export class InMemoryQualityRepo {
  private readonly nonconformances = new Map<string, { id: string; version: number }>();
  private readonly inspections = new Map<string, { id: string; version: number }>();
  private readonly commands = new Map<string, StoredCommand>();

  public seedNonconformance(id: string, version = 1): void {
    this.nonconformances.set(id, { id, version });
  }

  public seedInspection(id: string, version = 1): void {
    this.inspections.set(id, { id, version });
  }

  public getNonconformance(id: string): { id: string; version: number } | undefined {
    const row = this.nonconformances.get(id);
    return row === undefined ? undefined : { ...row };
  }

  public getInspection(id: string): { id: string; version: number } | undefined {
    const row = this.inspections.get(id);
    return row === undefined ? undefined : { ...row };
  }

  public bumpNonconformanceVersion(id: string, expectedVersion: number): number {
    const row = this.nonconformances.get(id);
    if (row === undefined) {
      throw new ApiError('NOT_FOUND', `Nonconformance ${id} was not found`, 404);
    }
    if (row.version !== expectedVersion) {
      throw new ApiError(
        'VERSION_CONFLICT',
        `Nonconformance ${id} expected version ${expectedVersion}, actual version ${row.version}`,
        409,
      );
    }
    const nextVersion = row.version + 1;
    row.version = nextVersion;
    return nextVersion;
  }

  public getCommand(idempotencyKey: string): StoredCommand | undefined {
    return this.commands.get(idempotencyKey);
  }

  public saveCommand(idempotencyKey: string, command: StoredCommand): void {
    this.commands.set(idempotencyKey, command);
  }

  public reset(): void {
    this.nonconformances.clear();
    this.inspections.clear();
    this.commands.clear();
  }
}

export interface ApproveDispositionOptions {
  repo?: InMemoryQualityRepo;
  now?: () => Date;
  generateId?: () => string;
}

export async function executeApproveDisposition(
  input: unknown,
  repo: InMemoryQualityRepo,
  now: () => Date,
  generateId: () => string,
): Promise<ApproveDispositionResponse> {
  const request = validateApproveDispositionRequest(input);
  const fingerprint = JSON.stringify(request);
  const existing = repo.getCommand(request.idempotencyKey);

  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      throw new ApiError(
        'IDEMPOTENCY_CONFLICT',
        `Idempotency key ${request.idempotencyKey} was already used with a different request`,
        409,
      );
    }
    return {
      ...existing.response,
      receipt: {
        ...existing.response.receipt,
        replayed: true,
      },
    };
  }

  const nonconformance = repo.getNonconformance(request.payload.nonconformance.id);
  if (nonconformance === undefined) {
    throw new ApiError(
      'NOT_FOUND',
      `Nonconformance ${request.payload.nonconformance.id} was not found`,
      404,
    );
  }
  if (nonconformance.version !== request.payload.nonconformance.expectedVersion) {
    throw new ApiError(
      'VERSION_CONFLICT',
      `Nonconformance ${nonconformance.id} expected version ${request.payload.nonconformance.expectedVersion}, actual version ${nonconformance.version}`,
      409,
    );
  }

  const inspection = repo.getInspection(request.payload.inspection.id);
  if (inspection === undefined) {
    throw new ApiError('NOT_FOUND', `Inspection ${request.payload.inspection.id} was not found`, 404);
  }
  if (inspection.version !== request.payload.inspection.expectedVersion) {
    throw new ApiError(
      'VERSION_CONFLICT',
      `Inspection ${inspection.id} expected version ${request.payload.inspection.expectedVersion}, actual version ${inspection.version}`,
      409,
    );
  }

  const decisionId = generateId();
  const nonconformanceVersion = repo.bumpNonconformanceVersion(
    nonconformance.id,
    request.payload.nonconformance.expectedVersion,
  );
  const receiptId = generateId();
  const completedAt = now().toISOString();

  const response: ApproveDispositionResponse = {
    status: 'completed',
    receipt: {
      receiptId,
      commandCode: 'quality.approveDisposition',
      idempotencyKey: request.idempotencyKey,
      resultKind: 'approved',
      completedAt,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'Nonconformance',
          objectId: nonconformance.id,
          version: nonconformanceVersion,
        },
        {
          objectType: 'Inspection',
          objectId: inspection.id,
          version: inspection.version,
        },
        {
          objectType: 'DispositionDecision',
          objectId: decisionId,
          version: 1,
        },
      ],
    },
    result: {
      nonconformanceId: nonconformance.id,
      dispositionDecisionId: decisionId,
    },
  };

  repo.saveCommand(request.idempotencyKey, { fingerprint, response });
  return response;
}

export function createApproveDispositionHandler(
  options: ApproveDispositionOptions = {},
): (input: unknown) => Promise<ApproveDispositionResponse> {
  const repo = options.repo ?? new InMemoryQualityRepo();
  const now = options.now ?? (() => new Date());
  const generateId = options.generateId ?? (() => randomUUID());
  return (input: unknown) => executeApproveDisposition(input, repo, now, generateId);
}

export const defaultQualityRepo = new InMemoryQualityRepo();
export const approveDisposition = createApproveDispositionHandler({ repo: defaultQualityRepo });
export const approveDispositionHandler = approveDisposition;
export const handler = approveDisposition;

export async function handleApproveDisposition(input: unknown): Promise<ApproveDispositionResponse> {
  return approveDisposition(input);
}

export default approveDisposition;
