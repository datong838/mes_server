import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.inspection.createDraft' as const;
const SCHEMA_VERSION = 'u21-core.1' as const;

export type InspectionPurpose = 'incoming' | 'process' | 'final' | 'reinspection';

export interface ObjectRef {
  id: string;
  expectedVersion: number;
}

export interface CreateDraftPayload {
  site: ObjectRef;
  lot: ObjectRef;
  reportLine?: ObjectRef;
  planRevision: ObjectRef;
  assignedInspector?: ObjectRef;
  scheduledAt?: string;
  inspectionPurpose: InspectionPurpose;
  draftPolicyRevisionId: string;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: CreateDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface CreateDraftResult {
  draftId: string;
  draftVersion: number;
  state: 'draft';
}

export interface StoredReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  affectedObjects: AffectedObject[];
}

export interface StoredCreateDraftRecord {
  fingerprint: string;
  request: CreateDraftRequest;
  receipt: StoredReceipt;
  result: CreateDraftResult;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: StoredReceipt & { replayed: boolean };
  result: CreateDraftResult;
}

export class CreateDraftError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'CreateDraftError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface CreateDraftRepository {
  findByIdempotencyKey(idempotencyKey: string): Promise<StoredCreateDraftRecord | null>;
  create(record: StoredCreateDraftRecord): Promise<{ created: boolean; record: StoredCreateDraftRecord }>;
}

export class InMemoryCreateDraftRepository implements CreateDraftRepository {
  private readonly records = new Map<string, StoredCreateDraftRecord>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<StoredCreateDraftRecord | null> {
    return this.records.get(idempotencyKey) ?? null;
  }

  async create(record: StoredCreateDraftRecord): Promise<{ created: boolean; record: StoredCreateDraftRecord }> {
    const existing = this.records.get(record.receipt.idempotencyKey);
    if (existing !== undefined) {
      return { created: false, record: existing };
    }
    this.records.set(record.receipt.idempotencyKey, record);
    return { created: true, record };
  }

  clear(): void {
    this.records.clear();
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const DATE_TIME_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const INSPECTION_PURPOSES: readonly InspectionPurpose[] = ['incoming', 'process', 'final', 'reinspection'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new CreateDraftError('VALIDATION_ERROR', `${path} ${message}`, 400, { path, message });
}

function joinPath(base: string, key: string): string {
  return base.length === 0 ? key : `${base}.${key}`;
}

function assertNoAdditionalProperties(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(joinPath(path, key), 'is not allowed');
    }
  }
}

function readString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    fail(path, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    fail(path, `must have length between ${minLength} and ${maxLength}`);
  }
  return value;
}

function readOptionalString(value: unknown, path: string, minLength: number, maxLength: number): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return readString(value, path, minLength, maxLength);
}

function readUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    fail(path, 'must be a valid uuid');
  }
  return value;
}

function readOptionalUuid(value: unknown, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return readUuid(value, path);
}

function readDate(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    fail(path, 'must be a date in YYYY-MM-DD format');
  }
  const parts = value.split('-');
  const yearText = parts[0];
  const monthText = parts[1];
  const dayText = parts[2];
  if (yearText === undefined || monthText === undefined || dayText === undefined) {
    fail(path, 'must be a date in YYYY-MM-DD format');
  }
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    fail(path, 'must be a valid calendar date');
  }
  return value;
}

function readDateTime(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DATE_TIME_RE.test(value) || Number.isNaN(Date.parse(value))) {
    fail(path, 'must be a date-time with timezone');
  }
  return value;
}

function readPositiveInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(path, 'must be an integer greater than or equal to 1');
  }
  return value;
}

function readObjectRef(value: unknown, path: string): ObjectRef {
  if (!isRecord(value)) {
    fail(path, 'must be an object');
  }
  assertNoAdditionalProperties(value, ['id', 'expectedVersion'], path);
  return {
    id: readUuid(value.id, joinPath(path, 'id')),
    expectedVersion: readPositiveInteger(value.expectedVersion, joinPath(path, 'expectedVersion')),
  };
}

function readOptionalObjectRef(value: unknown, path: string): ObjectRef | undefined {
  if (value === undefined) {
    return undefined;
  }
  return readObjectRef(value, path);
}

function readInspectionPurpose(value: unknown, path: string): InspectionPurpose {
  if (typeof value !== 'string' || !(INSPECTION_PURPOSES as readonly string[]).includes(value)) {
    fail(path, `must be one of ${INSPECTION_PURPOSES.join(', ')}`);
  }
  return value as InspectionPurpose;
}

function readPayload(value: unknown, path: string): CreateDraftPayload {
  if (!isRecord(value)) {
    fail(path, 'must be an object');
  }
  assertNoAdditionalProperties(
    value,
    [
      'site',
      'lot',
      'reportLine',
      'planRevision',
      'assignedInspector',
      'scheduledAt',
      'inspectionPurpose',
      'draftPolicyRevisionId',
    ],
    path,
  );

  const site = readObjectRef(value.site, joinPath(path, 'site'));
  const lot = readObjectRef(value.lot, joinPath(path, 'lot'));
  const reportLine = readOptionalObjectRef(value.reportLine, joinPath(path, 'reportLine'));
  const planRevision = readObjectRef(value.planRevision, joinPath(path, 'planRevision'));
  const assignedInspector = readOptionalObjectRef(value.assignedInspector, joinPath(path, 'assignedInspector'));
  const scheduledAt = value.scheduledAt === undefined ? undefined : readDateTime(value.scheduledAt, joinPath(path, 'scheduledAt'));
  const inspectionPurpose = readInspectionPurpose(value.inspectionPurpose, joinPath(path, 'inspectionPurpose'));
  const draftPolicyRevisionId = readUuid(value.draftPolicyRevisionId, joinPath(path, 'draftPolicyRevisionId'));

  const payload: CreateDraftPayload = {
    site,
    lot,
    planRevision,
    inspectionPurpose,
    draftPolicyRevisionId,
  };
  if (reportLine !== undefined) {
    payload.reportLine = reportLine;
  }
  if (assignedInspector !== undefined) {
    payload.assignedInspector = assignedInspector;
  }
  if (scheduledAt !== undefined) {
    payload.scheduledAt = scheduledAt;
  }
  return payload;
}

export function validateCreateDraftRequest(raw: unknown): CreateDraftRequest {
  if (!isRecord(raw)) {
    fail('request', 'must be an object');
  }
  assertNoAdditionalProperties(
    raw,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'approvalRef', 'dependencySnapshotId', 'payload'],
    'request',
  );
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    fail('request.schemaVersion', `must be ${SCHEMA_VERSION}`);
  }
  const idempotencyKey = readString(raw.idempotencyKey, 'request.idempotencyKey', 1, 128);
  const businessDate = readDate(raw.businessDate, 'request.businessDate');
  const reason = readString(raw.reason, 'request.reason', 1, 2000);
  const approvalRef = readOptionalUuid(raw.approvalRef, 'request.approvalRef');
  const dependencySnapshotId = readOptionalUuid(raw.dependencySnapshotId, 'request.dependencySnapshotId');
  const payload = readPayload(raw.payload, 'request.payload');

  const request: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload,
  };
  if (approvalRef !== undefined) {
    request.approvalRef = approvalRef;
  }
  if (dependencySnapshotId !== undefined) {
    request.dependencySnapshotId = dependencySnapshotId;
  }
  return request;
}

function normalizeForFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeForFingerprint(entry));
  }
  if (isRecord(value)) {
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      normalized[key] = normalizeForFingerprint(value[key]);
    }
    return normalized;
  }
  return value;
}

export function fingerprintCreateDraftRequest(request: CreateDraftRequest): string {
  return JSON.stringify(normalizeForFingerprint(request));
}

function toResponse(record: StoredCreateDraftRecord, replayed: boolean): CreateDraftResponse {
  return {
    status: 'completed',
    receipt: {
      ...record.receipt,
      replayed,
    },
    result: record.result,
  };
}

export interface CreateDraftDependencies {
  repo: CreateDraftRepository;
  now: () => Date;
  generateId: () => string;
}

export type CreateDraftHandler = (input: unknown) => Promise<CreateDraftResponse>;

export function createCreateDraftHandler(deps: Partial<CreateDraftDependencies> = {}): CreateDraftHandler {
  const repo = deps.repo ?? new InMemoryCreateDraftRepository();
  const now = deps.now ?? (() => new Date());
  const generateId = deps.generateId ?? (() => randomUUID());

  return async (rawInput: unknown): Promise<CreateDraftResponse> => {
    const request = validateCreateDraftRequest(rawInput);
    const fingerprint = fingerprintCreateDraftRequest(request);
    const existing = await repo.findByIdempotencyKey(request.idempotencyKey);
    if (existing !== null) {
      if (existing.fingerprint !== fingerprint) {
        throw new CreateDraftError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey was already used with a different request',
          409,
        );
      }
      return toResponse(existing, true);
    }

    const completedAt = now().toISOString();
    const draftId = generateId();
    const receiptId = generateId();
    const affectedObjects: AffectedObject[] = [
      {
        objectType: 'QualityInspectionDraft',
        objectId: draftId,
        version: 1,
      },
    ];
    const result: CreateDraftResult = {
      draftId,
      draftVersion: 1,
      state: 'draft',
    };
    const record: StoredCreateDraftRecord = {
      fingerprint,
      request,
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt,
        affectedObjects,
      },
      result,
    };

    const creation = await repo.create(record);
    if (!creation.created) {
      if (creation.record.fingerprint !== fingerprint) {
        throw new CreateDraftError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey was already used with a different request',
          409,
        );
      }
      return toResponse(creation.record, true);
    }
    return toResponse(creation.record, false);
  };
}

export const createDraftHandler = createCreateDraftHandler();
export const handler = createDraftHandler;
export default createDraftHandler;
