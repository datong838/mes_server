/**
 * quality.measurementAttempt.recordStarted
 *
 * 单文件内实现三层：
 *   - parse* / require*  -> handler 入参校验（对齐冻结 JSON Schema，additionalProperties=false 语义）
 *   - RecordStartedHandler.execute -> service 业务规则（存在性、CAS 版本、启动授权、幂等重放）
 *   - InMemoryQualityStore -> repo 数据访问（尝试控制/样件控制/采样集合/审批绑定 + 幂等台账）
 */
import { randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.measurementAttempt.recordStarted' as const;
export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;
export const RESULT_KIND = 'measurement_start_recorded' as const;
export const MAX_BIGINT = 9223372036854775807n;

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'ATTEMPT_NOT_FOUND'
  | 'ATTEMPT_ALREADY_STARTED'
  | 'VERSION_CONFLICT'
  | 'PIECE_NOT_FOUND'
  | 'PIECE_ALREADY_STARTED'
  | 'AUTHORITY_REJECTED'
  | 'INTERNAL_INVARIANT_VIOLATION';

export interface CommandErrorInfo {
  code: ErrorCode;
  message: string;
  field?: string | undefined;
}

export class CommandError extends Error {
  readonly code: ErrorCode;
  readonly field: string | undefined;

  constructor(code: ErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.field = field;
  }
}

export interface AttemptControlInput {
  id: string;
  expectedVersion: string;
}

export interface StartAuthorityNative {
  kind: 'native';
  nativeExecutionId: string;
}

export interface StartAuthorityControlledManual {
  kind: 'controlled_manual';
  manualAssignmentInputRevisionId: string;
}

export type StartAuthority = StartAuthorityNative | StartAuthorityControlledManual;

export interface RecordStartedPayload {
  attemptControl: AttemptControlInput;
  sourceInputRevisionId: string;
  actualStateOperatorId: string;
  startedAt: string;
  startedAttemptPieceIds: string[];
  startAuthority: StartAuthority;
}

export interface RecordStartedRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: RecordStartedPayload;
}

export type AffectedObjectType =
  | 'quality_sample_piece_control'
  | 'quality_sampling_collection_control'
  | 'quality_measurement_attempt_control'
  | 'approval_command_binding';

export interface RevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: RevisionRef;
}

export interface Receipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: typeof RESULT_KIND;
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface AttemptStartedResult {
  attemptId: string;
  controlId: string;
  version: string;
}

export interface RecordStartedResponse {
  status: 'completed';
  receipt: Receipt;
  result: {
    attempt: AttemptStartedResult;
  };
}

export type CommandResult =
  | { ok: true; response: RecordStartedResponse }
  | { ok: false; error: CommandErrorInfo };

/* ------------------------------------------------------------------ */
/* 基础校验工具                                                        */
/* ------------------------------------------------------------------ */

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;
const BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new CommandError('INVALID_ARGUMENT', `${field} must be an object`, field);
  }
  return value;
}

function requireNoExtraKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new CommandError(
        'INVALID_ARGUMENT',
        `${field}.${key} is not allowed by the frozen contract`,
        `${field}.${key}`,
      );
    }
  }
}

function requireString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    throw new CommandError('INVALID_ARGUMENT', `${field} must be a string`, field);
  }
  if (value.length < min || value.length > max) {
    throw new CommandError(
      'INVALID_ARGUMENT',
      `${field} length must be between ${min} and ${max}`,
      field,
    );
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  const raw = requireString(value, field, 1, 64);
  if (!UUID_PATTERN.test(raw)) {
    throw new CommandError('INVALID_ARGUMENT', `${field} must be a uuid`, field);
  }
  return raw;
}

function isCalendarDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1] ?? Number.NaN);
  const month = Number(match[2] ?? Number.NaN);
  const day = Number(match[3] ?? Number.NaN);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function requireBusinessDate(value: unknown, field: string): string {
  const raw = requireString(value, field, 10, 10);
  if (!isCalendarDate(raw)) {
    throw new CommandError('INVALID_ARGUMENT', `${field} must be a yyyy-MM-dd date`, field);
  }
  return raw;
}

function isMicrosecondTimestamp(value: string): boolean {
  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1] ?? Number.NaN);
  const month = Number(match[2] ?? Number.NaN);
  const day = Number(match[3] ?? Number.NaN);
  const hour = Number(match[4] ?? Number.NaN);
  const minute = Number(match[5] ?? Number.NaN);
  const second = Number(match[6] ?? Number.NaN);
  const parts = [year, month, day, hour, minute, second];
  if (parts.some((part) => !Number.isInteger(part))) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const normalized = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return isCalendarDate(normalized);
}

function requireMicrosecondTimestamp(value: unknown, field: string): string {
  const raw = requireString(value, field, 27, 27);
  if (!isMicrosecondTimestamp(raw)) {
    throw new CommandError(
      'INVALID_ARGUMENT',
      `${field} must be a UTC date-time with 6 fractional digits (yyyy-MM-ddTHH:mm:ss.ffffffZ)`,
      field,
    );
  }
  return raw;
}

function isPositiveBigintString(value: string): boolean {
  if (!BIGINT_PATTERN.test(value)) return false;
  return BigInt(value) <= MAX_BIGINT;
}

function requireBigintString(value: unknown, field: string): string {
  const raw = requireString(value, field, 1, 19);
  if (!isPositiveBigintString(raw)) {
    throw new CommandError(
      'INVALID_ARGUMENT',
      `${field} must be a positive BIGINT decimal string (<= 9223372036854775807)`,
      field,
    );
  }
  return raw;
}

function requireUuidList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new CommandError('INVALID_ARGUMENT', `${field} must be an array`, field);
  }
  if (value.length < 1 || value.length > 500) {
    throw new CommandError(
      'INVALID_ARGUMENT',
      `${field} must contain between 1 and 500 items`,
      field,
    );
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const id = requireUuid(item, field);
    if (seen.has(id)) {
      throw new CommandError('INVALID_ARGUMENT', `${field} must not contain duplicates`, field);
    }
    seen.add(id);
    result.push(id);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 入参解析                                                            */
/* ------------------------------------------------------------------ */

function parseStartAuthority(raw: unknown): StartAuthority {
  const authority = requireObject(raw, 'payload.startAuthority');
  const kind = authority.kind;
  if (kind === 'native') {
    requireNoExtraKeys(authority, ['kind', 'nativeExecutionId'], 'payload.startAuthority');
    return {
      kind: 'native',
      nativeExecutionId: requireUuid(
        authority.nativeExecutionId,
        'payload.startAuthority.nativeExecutionId',
      ),
    };
  }
  if (kind === 'controlled_manual') {
    requireNoExtraKeys(authority, ['kind', 'manualAssignmentInputRevisionId'], 'payload.startAuthority');
    return {
      kind: 'controlled_manual',
      manualAssignmentInputRevisionId: requireUuid(
        authority.manualAssignmentInputRevisionId,
        'payload.startAuthority.manualAssignmentInputRevisionId',
      ),
    };
  }
  throw new CommandError(
    'INVALID_ARGUMENT',
    'payload.startAuthority.kind must be "native" or "controlled_manual"',
    'payload.startAuthority.kind',
  );
}

function parsePayload(raw: unknown): RecordStartedPayload {
  const payload = requireObject(raw, 'payload');
  requireNoExtraKeys(
    payload,
    [
      'attemptControl',
      'sourceInputRevisionId',
      'actualStateOperatorId',
      'startedAt',
      'startedAttemptPieceIds',
      'startAuthority',
    ],
    'payload',
  );

  const attemptControlRaw = requireObject(payload.attemptControl, 'payload.attemptControl');
  requireNoExtraKeys(attemptControlRaw, ['id', 'expectedVersion'], 'payload.attemptControl');

  return {
    attemptControl: {
      id: requireUuid(attemptControlRaw.id, 'payload.attemptControl.id'),
      expectedVersion: requireBigintString(
        attemptControlRaw.expectedVersion,
        'payload.attemptControl.expectedVersion',
      ),
    },
    sourceInputRevisionId: requireUuid(
      payload.sourceInputRevisionId,
      'payload.sourceInputRevisionId',
    ),
    actualStateOperatorId: requireUuid(
      payload.actualStateOperatorId,
      'payload.actualStateOperatorId',
    ),
    startedAt: requireMicrosecondTimestamp(payload.startedAt, 'payload.startedAt'),
    startedAttemptPieceIds: requireUuidList(
      payload.startedAttemptPieceIds,
      'payload.startedAttemptPieceIds',
    ),
    startAuthority: parseStartAuthority(payload.startAuthority),
  };
}

export function parseRecordStartedRequest(raw: unknown): RecordStartedRequest {
  const root = requireObject(raw, '$');
  requireNoExtraKeys(
    root,
    ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'],
    '$',
  );

  if (root.schemaVersion !== SCHEMA_VERSION) {
    throw new CommandError(
      'INVALID_ARGUMENT',
      `schemaVersion must be "${SCHEMA_VERSION}"`,
      'schemaVersion',
    );
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: requireString(root.idempotencyKey, 'idempotencyKey', 1, 128),
    businessDate: requireBusinessDate(root.businessDate, 'businessDate'),
    reason: requireString(root.reason, 'reason', 1, 2000),
    payload: parsePayload(root.payload),
  };
}

/* ------------------------------------------------------------------ */
/* 幂等指纹                                                            */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

/* ------------------------------------------------------------------ */
/* repo（内存实现）                                                    */
/* ------------------------------------------------------------------ */

export interface AttemptRecord {
  readonly attemptId: string;
  readonly controlId: string;
  version: bigint;
  businessDate: string;
  startedAt: string;
  state: 'DRAFT' | 'STARTED';
  startedPieceIds: string[];
}

export interface PieceRecord {
  readonly pieceId: string;
  readonly collectionId: string;
  version: bigint;
  startedAt: string | null;
}

export interface CollectionRecord {
  readonly collectionId: string;
  version: bigint;
}

export interface ApprovalBindingRecord {
  readonly bindingId: string;
  readonly controlId: string;
  version: bigint;
}

export interface StoredReceipt {
  fingerprint: string;
  response: RecordStartedResponse;
}

export interface SeedAttemptInput {
  attemptId: string;
  controlId: string;
  version: bigint;
  businessDate?: string;
  state?: 'DRAFT' | 'STARTED';
  startedAt?: string;
  startedPieceIds?: string[];
}

export interface SeedPieceInput {
  pieceId: string;
  collectionId: string;
  version: bigint;
  startedAt?: string | null;
}

export interface SeedCollectionInput {
  collectionId: string;
  version: bigint;
}

export interface SeedApprovalBindingInput {
  bindingId: string;
  controlId: string;
  version: bigint;
}

export class InMemoryQualityStore {
  private readonly attemptsByControl = new Map<string, AttemptRecord>();
  private readonly pieces = new Map<string, PieceRecord>();
  private readonly collections = new Map<string, CollectionRecord>();
  private readonly approvalBindings = new Map<string, ApprovalBindingRecord>();
  private readonly nativeExecutions = new Set<string>();
  private readonly manualAssignments = new Set<string>();
  private readonly receipts = new Map<string, StoredReceipt>();

  seedAttempt(input: SeedAttemptInput): AttemptRecord {
    const record: AttemptRecord = {
      attemptId: input.attemptId,
      controlId: input.controlId,
      version: input.version,
      businessDate: input.businessDate ?? '1970-01-01',
      startedAt: input.startedAt ?? '',
      state: input.state ?? 'DRAFT',
      startedPieceIds: input.startedPieceIds ?? [],
    };
    this.attemptsByControl.set(record.controlId, record);
    return record;
  }

  getAttemptByControl(controlId: string): AttemptRecord | undefined {
    return this.attemptsByControl.get(controlId);
  }

  commitAttemptStarted(
    controlId: string,
    patch: { version: bigint; businessDate: string; startedAt: string; startedPieceIds: string[] },
  ): void {
    const record = this.attemptsByControl.get(controlId);
    if (!record) {
      throw new CommandError('ATTEMPT_NOT_FOUND', `attempt control ${controlId} missing in store`);
    }
    record.version = patch.version;
    record.businessDate = patch.businessDate;
    record.startedAt = patch.startedAt;
    record.startedPieceIds = patch.startedPieceIds;
    record.state = 'STARTED';
  }

  seedPiece(input: SeedPieceInput): PieceRecord {
    const record: PieceRecord = {
      pieceId: input.pieceId,
      collectionId: input.collectionId,
      version: input.version,
      startedAt: input.startedAt ?? null,
    };
    this.pieces.set(record.pieceId, record);
    return record;
  }

  getPiece(pieceId: string): PieceRecord | undefined {
    return this.pieces.get(pieceId);
  }

  commitPieceStarted(pieceId: string, patch: { version: bigint; startedAt: string }): void {
    const record = this.pieces.get(pieceId);
    if (!record) {
      throw new CommandError('PIECE_NOT_FOUND', `sample piece control ${pieceId} missing in store`);
    }
    record.version = patch.version;
    record.startedAt = patch.startedAt;
  }

  seedCollection(input: SeedCollectionInput): CollectionRecord {
    const record: CollectionRecord = {
      collectionId: input.collectionId,
      version: input.version,
    };
    this.collections.set(record.collectionId, record);
    return record;
  }

  getCollection(collectionId: string): CollectionRecord | undefined {
    return this.collections.get(collectionId);
  }

  commitCollectionVersion(collectionId: string, version: bigint): void {
    const record = this.collections.get(collectionId);
    if (!record) {
      throw new CommandError(
        'INTERNAL_INVARIANT_VIOLATION',
        `sampling collection control ${collectionId} missing in store`,
      );
    }
    record.version = version;
  }

  seedApprovalBinding(input: SeedApprovalBindingInput): ApprovalBindingRecord {
    const record: ApprovalBindingRecord = {
      bindingId: input.bindingId,
      controlId: input.controlId,
      version: input.version,
    };
    this.approvalBindings.set(record.bindingId, record);
    return record;
  }

  findApprovalBindingByControl(controlId: string): ApprovalBindingRecord | undefined {
    for (const binding of this.approvalBindings.values()) {
      if (binding.controlId === controlId) return binding;
    }
    return undefined;
  }

  commitApprovalBindingVersion(bindingId: string, version: bigint): void {
    const record = this.approvalBindings.get(bindingId);
    if (!record) {
      throw new CommandError(
        'INTERNAL_INVARIANT_VIOLATION',
        `approval command binding ${bindingId} missing in store`,
      );
    }
    record.version = version;
  }

  seedNativeExecution(nativeExecutionId: string): void {
    this.nativeExecutions.add(nativeExecutionId);
  }

  hasNativeExecution(nativeExecutionId: string): boolean {
    return this.nativeExecutions.has(nativeExecutionId);
  }

  seedManualAssignment(manualAssignmentInputRevisionId: string): void {
    this.manualAssignments.add(manualAssignmentInputRevisionId);
  }

  hasManualAssignment(manualAssignmentInputRevisionId: string): boolean {
    return this.manualAssignments.has(manualAssignmentInputRevisionId);
  }

  findReceipt(idempotencyKey: string): StoredReceipt | undefined {
    return this.receipts.get(idempotencyKey);
  }

  saveReceipt(idempotencyKey: string, fingerprint: string, response: RecordStartedResponse): void {
    this.receipts.set(idempotencyKey, { fingerprint, response });
  }
}

/* ------------------------------------------------------------------ */
/* handler / service                                                   */
/* ------------------------------------------------------------------ */

function defaultClock(): string {
  const iso = new Date().toISOString();
  return `${iso.slice(0, 23)}000Z`;
}

export interface RecordStartedHandlerOptions {
  store?: InMemoryQualityStore;
  clock?: () => string;
  idFactory?: () => string;
}

export class RecordStartedHandler {
  private readonly store: InMemoryQualityStore;
  private readonly clock: () => string;
  private readonly idFactory: () => string;

  constructor(options: RecordStartedHandlerOptions = {}) {
    this.store = options.store ?? new InMemoryQualityStore();
    this.clock = options.clock ?? defaultClock;
    this.idFactory = options.idFactory ?? randomUUID;
  }

  get repository(): InMemoryQualityStore {
    return this.store;
  }

  handle(raw: unknown): CommandResult {
    let request: RecordStartedRequest;
    try {
      request = parseRecordStartedRequest(raw);
    } catch (error) {
      if (error instanceof CommandError) {
        return { ok: false, error: { code: error.code, message: error.message, field: error.field } };
      }
      throw error;
    }

    try {
      return { ok: true, response: this.execute(request) };
    } catch (error) {
      if (error instanceof CommandError) {
        return { ok: false, error: { code: error.code, message: error.message, field: error.field } };
      }
      throw error;
    }
  }

  private execute(request: RecordStartedRequest): RecordStartedResponse {
    const fingerprint = stableStringify(request);
    const stored = this.store.findReceipt(request.idempotencyKey);
    if (stored) {
      if (stored.fingerprint !== fingerprint) {
        throw new CommandError(
          'IDEMPOTENCY_KEY_REUSED',
          'idempotencyKey was already used with a different request body',
          'idempotencyKey',
        );
      }
      return {
        ...stored.response,
        receipt: { ...stored.response.receipt, replayed: true },
      };
    }

    const { payload } = request;

    const attempt = this.store.getAttemptByControl(payload.attemptControl.id);
    if (!attempt) {
      throw new CommandError(
        'ATTEMPT_NOT_FOUND',
        `measurement attempt control ${payload.attemptControl.id} does not exist`,
        'payload.attemptControl.id',
      );
    }

    const currentVersion = attempt.version.toString();
    if (currentVersion !== payload.attemptControl.expectedVersion) {
      throw new CommandError(
        'VERSION_CONFLICT',
        `expectedVersion ${payload.attemptControl.expectedVersion} does not match current version ${currentVersion}`,
        'payload.attemptControl.expectedVersion',
      );
    }

    if (attempt.state === 'STARTED') {
      throw new CommandError(
        'ATTEMPT_ALREADY_STARTED',
        `measurement attempt control ${attempt.controlId} was already started at ${attempt.startedAt}`,
        'payload.attemptControl.id',
      );
    }

    const authority = payload.startAuthority;
    if (authority.kind === 'native') {
      if (!this.store.hasNativeExecution(authority.nativeExecutionId)) {
        throw new CommandError(
          'AUTHORITY_REJECTED',
          `native execution ${authority.nativeExecutionId} is not registered for this attempt`,
          'payload.startAuthority.nativeExecutionId',
        );
      }
    } else if (!this.store.hasManualAssignment(authority.manualAssignmentInputRevisionId)) {
      throw new CommandError(
        'AUTHORITY_REJECTED',
        `controlled manual assignment ${authority.manualAssignmentInputRevisionId} is not registered for this attempt`,
        'payload.startAuthority.manualAssignmentInputRevisionId',
      );
    }

    const pieces: PieceRecord[] = [];
    for (const pieceId of payload.startedAttemptPieceIds) {
      const piece = this.store.getPiece(pieceId);
      if (!piece) {
        throw new CommandError(
          'PIECE_NOT_FOUND',
          `sample piece control ${pieceId} does not exist`,
          'payload.startedAttemptPieceIds',
        );
      }
      if (piece.startedAt !== null) {
        throw new CommandError(
          'PIECE_ALREADY_STARTED',
          `sample piece control ${pieceId} was already started at ${piece.startedAt}`,
          'payload.startedAttemptPieceIds',
        );
      }
      pieces.push(piece);
    }

    const receiptId = this.idFactory();
    if (!UUID_PATTERN.test(receiptId)) {
      throw new CommandError(
        'INTERNAL_INVARIANT_VIOLATION',
        'idFactory produced a receiptId that is not a uuid',
      );
    }
    const completedAt = this.clock();
    if (!isMicrosecondTimestamp(completedAt)) {
      throw new CommandError(
        'INTERNAL_INVARIANT_VIOLATION',
        'clock produced a completedAt that is not a 6-digit UTC timestamp',
      );
    }

    const committedVersion = attempt.version + 1n;
    this.store.commitAttemptStarted(attempt.controlId, {
      version: committedVersion,
      businessDate: request.businessDate,
      startedAt: payload.startedAt,
      startedPieceIds: [...payload.startedAttemptPieceIds],
    });

    const pieceObjects: AffectedObject[] = [];
    const collectionObjects = new Map<string, AffectedObject>();
    for (const piece of pieces) {
      const pieceVersion = piece.version + 1n;
      this.store.commitPieceStarted(piece.pieceId, {
        version: pieceVersion,
        startedAt: payload.startedAt,
      });
      pieceObjects.push({
        objectType: 'quality_sample_piece_control',
        objectId: piece.pieceId,
        revisionRef: { kind: 'cas', committedVersion: pieceVersion.toString() },
      });

      if (!collectionObjects.has(piece.collectionId)) {
        const collection = this.store.getCollection(piece.collectionId);
        if (collection) {
          const collectionVersion = collection.version + 1n;
          this.store.commitCollectionVersion(collection.collectionId, collectionVersion);
          collectionObjects.set(collection.collectionId, {
            objectType: 'quality_sampling_collection_control',
            objectId: collection.collectionId,
            revisionRef: { kind: 'cas', committedVersion: collectionVersion.toString() },
          });
        }
      }
    }

    const bindingObjects: AffectedObject[] = [];
    const binding = this.store.findApprovalBindingByControl(attempt.controlId);
    if (binding) {
      const bindingVersion = binding.version + 1n;
      this.store.commitApprovalBindingVersion(binding.bindingId, bindingVersion);
      bindingObjects.push({
        objectType: 'approval_command_binding',
        objectId: binding.bindingId,
        revisionRef: { kind: 'cas', committedVersion: bindingVersion.toString() },
      });
    }

    const response: RecordStartedResponse = {
      status: 'completed',
      receipt: {
        receiptId,
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: RESULT_KIND,
        completedAt,
        replayed: false,
        affectedObjects: [
          {
            objectType: 'quality_measurement_attempt_control',
            objectId: attempt.controlId,
            revisionRef: { kind: 'cas', committedVersion: committedVersion.toString() },
          },
          ...pieceObjects,
          ...[...collectionObjects.values()],
          ...bindingObjects,
        ],
      },
      result: {
        attempt: {
          attemptId: attempt.attemptId,
          controlId: attempt.controlId,
          version: committedVersion.toString(),
        },
      },
    };

    this.store.saveReceipt(request.idempotencyKey, fingerprint, response);
    return response;
  }
}

export function createRecordStartedHandler(
  options: RecordStartedHandlerOptions = {},
): RecordStartedHandler {
  return new RecordStartedHandler(options);
}

const defaultHandler = new RecordStartedHandler();

export function recordStarted(raw: unknown): CommandResult {
  return defaultHandler.handle(raw);
}
