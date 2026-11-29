import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.samplePiece.extendRetention' as const;
export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;

const MAX_BIGINT_DECIMAL = '9223372036854775807';
const POSITIVE_DECIMAL_PATTERN = /^[1-9][0-9]{0,18}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const MICRO_DATE_TIME_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{6})Z$/;

const TOP_LEVEL_KEYS: readonly string[] = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'];
const PAYLOAD_KEYS: readonly string[] = [
  'pieceControl',
  'sourceInputRevisionId',
  'actualStateOperatorId',
  'newRetentionUntil',
  'extensionApproval',
];
const EXTENSION_APPROVAL_KEYS: readonly string[] = ['approvalBinding', 'dependencySnapshot'];
const VERSION_REF_KEYS: readonly string[] = ['id', 'expectedVersion'];

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ExtendRetentionErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'APPROVAL_NOT_SATISFIED'
  | 'RETENTION_NOT_EXTENDED';

export class ExtendRetentionError extends Error {
  readonly code: ExtendRetentionErrorCode;
  readonly httpStatus: number;
  readonly details: readonly ValidationIssue[];

  constructor(
    code: ExtendRetentionErrorCode,
    httpStatus: number,
    message: string,
    details: readonly ValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'ExtendRetentionError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface VersionRef {
  id: string;
  expectedVersion: string;
}

export interface ExtendRetentionPayload {
  pieceControl: VersionRef;
  sourceInputRevisionId: string;
  actualStateOperatorId: string;
  newRetentionUntil: string;
  extensionApproval: {
    approvalBinding: VersionRef;
    dependencySnapshot: VersionRef;
  };
}

export interface ExtendRetentionRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: ExtendRetentionPayload;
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

export interface ExtendRetentionResponse {
  status: 'completed';
  receipt: {
    receiptId: string;
    commandCode: typeof COMMAND_CODE;
    idempotencyKey: string;
    resultKind: 'sample_retention_extended';
    completedAt: string;
    replayed: boolean;
    affectedObjects: AffectedObject[];
  };
  result: {
    piece: {
      pieceId: string;
      controlId: string;
      version: string;
      retentionUntil: string;
    };
  };
}

export interface IdempotencyRecord {
  requestHash: string;
  response: ExtendRetentionResponse;
}

export interface PieceControlRecord {
  readonly id: string;
  readonly pieceId: string;
  readonly version: string;
  readonly retentionUntil: string;
  readonly updatedAt: string;
}

export interface PieceControlPatch {
  retentionUntil: string;
  updatedAt: string;
}

export type ApprovalStatus = 'approved' | 'pending' | 'rejected';

export interface ApprovalBindingRecord {
  readonly id: string;
  readonly version: string;
  readonly status: ApprovalStatus;
  readonly updatedAt: string;
}

export interface DependencySnapshotRecord {
  readonly id: string;
  readonly version: string;
}

export interface ExtensionRepo {
  getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): Promise<void>;
  getPieceControl(id: string): Promise<PieceControlRecord | undefined>;
  casPieceControl(id: string, expectedVersion: string, patch: PieceControlPatch): Promise<PieceControlRecord | undefined>;
  getApprovalBinding(id: string): Promise<ApprovalBindingRecord | undefined>;
  casApprovalBinding(id: string, expectedVersion: string, updatedAt: string): Promise<ApprovalBindingRecord | undefined>;
  getDependencySnapshot(id: string): Promise<DependencySnapshotRecord | undefined>;
}

function cloneResponse(response: ExtendRetentionResponse): ExtendRetentionResponse {
  return {
    status: response.status,
    receipt: {
      ...response.receipt,
      affectedObjects: response.receipt.affectedObjects.map((object) => ({
        objectType: object.objectType,
        objectId: object.objectId,
        revisionRef: { kind: object.revisionRef.kind, committedVersion: object.revisionRef.committedVersion },
      })),
    },
    result: { piece: { ...response.result.piece } },
  };
}

export class InMemoryExtensionRepo implements ExtensionRepo {
  private readonly pieceControls = new Map<string, PieceControlRecord>();
  private readonly approvalBindings = new Map<string, ApprovalBindingRecord>();
  private readonly dependencySnapshots = new Map<string, DependencySnapshotRecord>();
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord>();

  seedPieceControl(record: PieceControlRecord): void {
    this.pieceControls.set(record.id, { ...record });
  }

  seedApprovalBinding(record: ApprovalBindingRecord): void {
    this.approvalBindings.set(record.id, { ...record });
  }

  seedDependencySnapshot(record: DependencySnapshotRecord): void {
    this.dependencySnapshots.set(record.id, { ...record });
  }

  async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    const stored = this.idempotencyRecords.get(idempotencyKey);
    if (!stored) {
      return undefined;
    }
    return { requestHash: stored.requestHash, response: cloneResponse(stored.response) };
  }

  async saveIdempotencyRecord(idempotencyKey: string, record: IdempotencyRecord): Promise<void> {
    this.idempotencyRecords.set(idempotencyKey, {
      requestHash: record.requestHash,
      response: cloneResponse(record.response),
    });
  }

  async getPieceControl(id: string): Promise<PieceControlRecord | undefined> {
    const found = this.pieceControls.get(id);
    return found ? { ...found } : undefined;
  }

  async casPieceControl(id: string, expectedVersion: string, patch: PieceControlPatch): Promise<PieceControlRecord | undefined> {
    const current = this.pieceControls.get(id);
    if (!current || current.version !== expectedVersion) {
      return undefined;
    }
    const next: PieceControlRecord = {
      id: current.id,
      pieceId: current.pieceId,
      version: incrementDecimal(current.version),
      retentionUntil: patch.retentionUntil,
      updatedAt: patch.updatedAt,
    };
    this.pieceControls.set(id, next);
    return { ...next };
  }

  async getApprovalBinding(id: string): Promise<ApprovalBindingRecord | undefined> {
    const found = this.approvalBindings.get(id);
    return found ? { ...found } : undefined;
  }

  async casApprovalBinding(id: string, expectedVersion: string, updatedAt: string): Promise<ApprovalBindingRecord | undefined> {
    const current = this.approvalBindings.get(id);
    if (!current || current.version !== expectedVersion) {
      return undefined;
    }
    const next: ApprovalBindingRecord = {
      id: current.id,
      version: incrementDecimal(current.version),
      status: current.status,
      updatedAt,
    };
    this.approvalBindings.set(id, next);
    return { ...next };
  }

  async getDependencySnapshot(id: string): Promise<DependencySnapshotRecord | undefined> {
    const found = this.dependencySnapshots.get(id);
    return found ? { ...found } : undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareDecimal(left: string, right: string): number {
  if (left.length !== right.length) {
    return left.length < right.length ? -1 : 1;
  }
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

export function incrementDecimal(value: string): string {
  const digits = value.split('');
  let carry = 1;
  for (let index = digits.length - 1; index >= 0 && carry > 0; index -= 1) {
    const digit = digits[index];
    if (digit === undefined) {
      continue;
    }
    const next = digit.charCodeAt(0) - 48 + carry;
    digits[index] = String(next % 10);
    carry = next >= 10 ? 1 : 0;
  }
  if (carry > 0) {
    digits.unshift('1');
  }
  return digits.join('');
}

function parseTimestamp(value: string): number {
  const match = MICRO_DATE_TIME_PATTERN.exec(value);
  if (!match) {
    return Date.parse(value);
  }
  const base = match[1];
  const fraction = match[2];
  if (base === undefined || fraction === undefined) {
    return Date.parse(value);
  }
  return Date.parse(`${base}.${fraction.slice(0, 3)}Z`);
}

function formatTimestamp(date: Date): string {
  const iso = date.toISOString();
  const micros = String(date.getUTCMilliseconds() * 1000).padStart(6, '0');
  return `${iso.slice(0, 19)}.${micros}Z`;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, message: 'is not an allowed property' });
    }
  }
}

function asObject(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): Record<string, unknown> | undefined {
  if (value === undefined) {
    issues.push({ path, message: 'is required' });
    return undefined;
  }
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  return value;
}

function readBoundedString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
  issues: ValidationIssue[],
): string {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return '';
  }
  if (value.length < minLength || value.length > maxLength) {
    issues.push({ path, message: `length must be between ${minLength} and ${maxLength}` });
    return value;
  }
  return value;
}

function readUuid(value: unknown, path: string, issues: ValidationIssue[]): string {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a uuid string' });
    return '';
  }
  if (!UUID_PATTERN.test(value)) {
    issues.push({ path, message: 'must match the uuid format' });
    return value;
  }
  return value;
}

function readPositiveDecimal(value: unknown, path: string, issues: ValidationIssue[]): string {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a decimal string' });
    return '';
  }
  if (!POSITIVE_DECIMAL_PATTERN.test(value) || compareDecimal(value, MAX_BIGINT_DECIMAL) > 0) {
    issues.push({ path, message: 'must be a positive BIGINT decimal string within 9223372036854775807' });
    return value;
  }
  return value;
}

function readDate(value: unknown, path: string, issues: ValidationIssue[]): string {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a date string' });
    return '';
  }
  if (!DATE_PATTERN.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))) {
    issues.push({ path, message: 'must be a valid calendar date (YYYY-MM-DD)' });
    return value;
  }
  return value;
}

function readDateTime(value: unknown, path: string, issues: ValidationIssue[]): string {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a date-time string' });
    return '';
  }
  if (!DATE_TIME_PATTERN.test(value) || Number.isNaN(parseTimestamp(value))) {
    issues.push({ path, message: 'must be a valid UTC date-time with microsecond precision' });
    return value;
  }
  return value;
}

export function parseExtendRetentionRequest(raw: unknown): ExtendRetentionRequest {
  if (!isPlainObject(raw)) {
    throw new ExtendRetentionError('INVALID_REQUEST', 400, 'request body must be a JSON object', [
      { path: '$', message: 'must be an object' },
    ]);
  }

  const issues: ValidationIssue[] = [];
  rejectUnknownKeys(raw, TOP_LEVEL_KEYS, '$', issues);

  const schemaVersion = raw['schemaVersion'];
  if (schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must be "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = readBoundedString(raw['idempotencyKey'], '$.idempotencyKey', 1, 128, issues);
  const businessDate = readDate(raw['businessDate'], '$.businessDate', issues);
  const reason = readBoundedString(raw['reason'], '$.reason', 1, 2000, issues);

  let pieceControl: VersionRef = { id: '', expectedVersion: '' };
  let sourceInputRevisionId = '';
  let actualStateOperatorId = '';
  let newRetentionUntil = '';
  let extensionApproval: ExtendRetentionPayload['extensionApproval'] = {
    approvalBinding: { id: '', expectedVersion: '' },
    dependencySnapshot: { id: '', expectedVersion: '' },
  };

  const payloadRaw = asObject(raw['payload'], '$.payload', issues);
  if (payloadRaw) {
    rejectUnknownKeys(payloadRaw, PAYLOAD_KEYS, '$.payload', issues);

    const pieceControlRaw = asObject(payloadRaw['pieceControl'], '$.payload.pieceControl', issues);
    if (pieceControlRaw) {
      rejectUnknownKeys(pieceControlRaw, VERSION_REF_KEYS, '$.payload.pieceControl', issues);
      pieceControl = {
        id: readUuid(pieceControlRaw['id'], '$.payload.pieceControl.id', issues),
        expectedVersion: readPositiveDecimal(
          pieceControlRaw['expectedVersion'],
          '$.payload.pieceControl.expectedVersion',
          issues,
        ),
      };
    }

    sourceInputRevisionId = readUuid(
      payloadRaw['sourceInputRevisionId'],
      '$.payload.sourceInputRevisionId',
      issues,
    );
    actualStateOperatorId = readUuid(
      payloadRaw['actualStateOperatorId'],
      '$.payload.actualStateOperatorId',
      issues,
    );
    newRetentionUntil = readDateTime(payloadRaw['newRetentionUntil'], '$.payload.newRetentionUntil', issues);

    const approvalRaw = asObject(payloadRaw['extensionApproval'], '$.payload.extensionApproval', issues);
    if (approvalRaw) {
      rejectUnknownKeys(approvalRaw, EXTENSION_APPROVAL_KEYS, '$.payload.extensionApproval', issues);

      const bindingRaw = asObject(
        approvalRaw['approvalBinding'],
        '$.payload.extensionApproval.approvalBinding',
        issues,
      );
      if (bindingRaw) {
        rejectUnknownKeys(bindingRaw, VERSION_REF_KEYS, '$.payload.extensionApproval.approvalBinding', issues);
        extensionApproval = {
          ...extensionApproval,
          approvalBinding: {
            id: readUuid(bindingRaw['id'], '$.payload.extensionApproval.approvalBinding.id', issues),
            expectedVersion: readPositiveDecimal(
              bindingRaw['expectedVersion'],
              '$.payload.extensionApproval.approvalBinding.expectedVersion',
              issues,
            ),
          },
        };
      }

      const snapshotRaw = asObject(
        approvalRaw['dependencySnapshot'],
        '$.payload.extensionApproval.dependencySnapshot',
        issues,
      );
      if (snapshotRaw) {
        rejectUnknownKeys(snapshotRaw, VERSION_REF_KEYS, '$.payload.extensionApproval.dependencySnapshot', issues);
        extensionApproval = {
          ...extensionApproval,
          dependencySnapshot: {
            id: readUuid(snapshotRaw['id'], '$.payload.extensionApproval.dependencySnapshot.id', issues),
            expectedVersion: readPositiveDecimal(
              snapshotRaw['expectedVersion'],
              '$.payload.extensionApproval.dependencySnapshot.expectedVersion',
              issues,
            ),
          },
        };
      }
    }
  }

  if (issues.length > 0) {
    throw new ExtendRetentionError('INVALID_REQUEST', 400, 'request failed schema validation', issues);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      pieceControl,
      sourceInputRevisionId,
      actualStateOperatorId,
      newRetentionUntil,
      extensionApproval,
    },
  };
}

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalize(entry)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const body = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',');
    return `{${body}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'null' : encoded;
}

function hashRequest(request: ExtendRetentionRequest): string {
  return createHash('sha256').update(canonicalize(request)).digest('hex');
}

export interface ExtendRetentionDeps {
  repo: ExtensionRepo;
  now?: () => Date;
  generateId?: () => string;
}

export async function extendRetention(
  rawRequest: unknown,
  deps: ExtendRetentionDeps,
): Promise<ExtendRetentionResponse> {
  const request = parseExtendRetentionRequest(rawRequest);
  const repo = deps.repo;
  const now = deps.now ?? (() => new Date());
  const generateId = deps.generateId ?? (() => randomUUID());

  const requestHash = hashRequest(request);
  const existing = await repo.getIdempotencyRecord(request.idempotencyKey);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new ExtendRetentionError(
        'IDEMPOTENCY_CONFLICT',
        409,
        'idempotency key is already bound to a different request payload',
        [{ path: '$.idempotencyKey', message: 'already used with a different payload' }],
      );
    }
    return {
      ...existing.response,
      receipt: { ...existing.response.receipt, replayed: true },
    };
  }

  const { pieceControl, extensionApproval, newRetentionUntil } = request.payload;

  const approval = await repo.getApprovalBinding(extensionApproval.approvalBinding.id);
  if (!approval) {
    throw new ExtendRetentionError(
      'NOT_FOUND',
      404,
      `approval binding ${extensionApproval.approvalBinding.id} was not found`,
    );
  }
  if (approval.version !== extensionApproval.approvalBinding.expectedVersion) {
    throw new ExtendRetentionError(
      'VERSION_CONFLICT',
      409,
      `approval binding ${approval.id} version conflict: expected ${extensionApproval.approvalBinding.expectedVersion}, found ${approval.version}`,
    );
  }
  if (approval.status !== 'approved') {
    throw new ExtendRetentionError(
      'APPROVAL_NOT_SATISFIED',
      422,
      `approval binding ${approval.id} is not in approved state (found ${approval.status})`,
    );
  }

  const snapshot = await repo.getDependencySnapshot(extensionApproval.dependencySnapshot.id);
  if (!snapshot) {
    throw new ExtendRetentionError(
      'NOT_FOUND',
      404,
      `dependency snapshot ${extensionApproval.dependencySnapshot.id} was not found`,
    );
  }
  if (snapshot.version !== extensionApproval.dependencySnapshot.expectedVersion) {
    throw new ExtendRetentionError(
      'VERSION_CONFLICT',
      409,
      `dependency snapshot ${snapshot.id} version conflict: expected ${extensionApproval.dependencySnapshot.expectedVersion}, found ${snapshot.version}`,
    );
  }

  const piece = await repo.getPieceControl(pieceControl.id);
  if (!piece) {
    throw new ExtendRetentionError('NOT_FOUND', 404, `sample piece control ${pieceControl.id} was not found`);
  }
  if (piece.version !== pieceControl.expectedVersion) {
    throw new ExtendRetentionError(
      'VERSION_CONFLICT',
      409,
      `sample piece control ${piece.id} version conflict: expected ${pieceControl.expectedVersion}, found ${piece.version}`,
    );
  }
  if (!(parseTimestamp(newRetentionUntil) > parseTimestamp(piece.retentionUntil))) {
    throw new ExtendRetentionError(
      'RETENTION_NOT_EXTENDED',
      422,
      `newRetentionUntil ${newRetentionUntil} must be later than current retentionUntil ${piece.retentionUntil}`,
    );
  }

  const completedAt = formatTimestamp(now());

  const updatedPiece = await repo.casPieceControl(piece.id, piece.version, {
    retentionUntil: newRetentionUntil,
    updatedAt: completedAt,
  });
  if (!updatedPiece) {
    throw new ExtendRetentionError(
      'VERSION_CONFLICT',
      409,
      `sample piece control ${piece.id} changed concurrently while committing`,
    );
  }

  const updatedApproval = await repo.casApprovalBinding(approval.id, approval.version, completedAt);
  if (!updatedApproval) {
    throw new ExtendRetentionError(
      'VERSION_CONFLICT',
      409,
      `approval binding ${approval.id} changed concurrently while committing`,
    );
  }

  const response: ExtendRetentionResponse = {
    status: 'completed',
    receipt: {
      receiptId: generateId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'sample_retention_extended',
      completedAt,
      replayed: false,
      affectedObjects: [
        {
          objectType: 'quality_sample_piece_control',
          objectId: updatedPiece.id,
          revisionRef: { kind: 'cas', committedVersion: updatedPiece.version },
        },
        {
          objectType: 'approval_command_binding',
          objectId: updatedApproval.id,
          revisionRef: { kind: 'cas', committedVersion: updatedApproval.version },
        },
      ],
    },
    result: {
      piece: {
        pieceId: updatedPiece.pieceId,
        controlId: updatedPiece.id,
        version: updatedPiece.version,
        retentionUntil: updatedPiece.retentionUntil,
      },
    },
  };

  await repo.saveIdempotencyRecord(request.idempotencyKey, { requestHash, response });
  return cloneResponse(response);
}

export function createExtendRetentionHandler(
  deps: ExtendRetentionDeps,
): (rawRequest: unknown) => Promise<ExtendRetentionResponse> {
  return (rawRequest: unknown) => extendRetention(rawRequest, deps);
}
