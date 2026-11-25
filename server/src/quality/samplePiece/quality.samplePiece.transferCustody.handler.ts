/**
 * M-quality / quality.samplePiece.transferCustody
 *
 * 样品（sample piece）保管权移交命令。
 *
 * 分层：
 *  - handler：契约入参校验（冻结 schema）+ 编排 + 幂等/并发控制
 *  - service：业务规则（CAS 版本校验、保管状态迁移、回执生成）
 *  - repo：数据访问（interface + 内存实现，便于替换为真实持久层）
 *
 * 错误码：VALIDATION_ERROR(400) / PIECE_NOT_FOUND(404) / VERSION_CONFLICT(409) /
 *         IDEMPOTENCY_CONFLICT(409)
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.samplePiece.transferCustody' as const;
export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;
export const RESULT_KIND = 'sample_custody_recorded' as const;

/* -------------------------------------------------------------------------- */
/* errors                                                                     */
/* -------------------------------------------------------------------------- */

export type TransferCustodyErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_CONFLICT'
  | 'PIECE_NOT_FOUND'
  | 'VERSION_CONFLICT';

export class TransferCustodyError extends Error {
  readonly code: TransferCustodyErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: TransferCustodyErrorCode,
    httpStatus: number,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'TransferCustodyError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export function isTransferCustodyError(error: unknown): error is TransferCustodyError {
  return error instanceof TransferCustodyError;
}

/* -------------------------------------------------------------------------- */
/* request contract                                                           */
/* -------------------------------------------------------------------------- */

export interface PieceControlRef {
  id: string;
  /** 正 BIGINT 业务 CAS 的十进制字符串，不使用 JS number */
  expectedVersion: string;
}

export interface ConfirmedStorageHandover {
  kind: 'confirmed_storage';
  toKeeperId: string;
  toStorageLocationId: string;
  receiptInputRevisionId: string;
}

export interface PendingHandover {
  kind: 'pending_handover';
  intendedKeeperId: string | null;
  intendedStorageLocationId: string | null;
}

export type Handover = ConfirmedStorageHandover | PendingHandover;

export interface TransferCustodyPayload {
  pieceControl: PieceControlRef;
  sourceInputRevisionId: string;
  actualStateOperatorId: string;
  /** RFC3339，微秒精度：YYYY-MM-DDTHH:mm:ss.ffffffZ */
  handedAt: string;
  handover: Handover;
}

export interface TransferCustodyRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: TransferCustodyPayload;
}

/* -------------------------------------------------------------------------- */
/* response contract                                                          */
/* -------------------------------------------------------------------------- */

export type AffectedObjectType =
  | 'quality_sample_piece_control'
  | 'quality_sampling_collection_control'
  | 'quality_measurement_attempt_control'
  | 'approval_command_binding';

export interface CasRevisionRef {
  kind: 'cas';
  committedVersion: string;
}

export interface AffectedObject {
  objectType: AffectedObjectType;
  objectId: string;
  revisionRef: CasRevisionRef;
}

export interface TransferCustodyReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: typeof RESULT_KIND;
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface TransferCustodyResultPiece {
  pieceId: string;
  controlId: string;
  version: string;
}

export interface TransferCustodyResponse {
  status: 'completed';
  receipt: TransferCustodyReceipt;
  result: { piece: TransferCustodyResultPiece };
}

/* -------------------------------------------------------------------------- */
/* primitive validators                                                       */
/* -------------------------------------------------------------------------- */

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const BIGINT_MAX = BigInt('9223372036854775807');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function isNullableUuid(value: unknown): value is string | null {
  return value === null || isUuid(value);
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

function isMicrosecondInstant(value: unknown): value is string {
  if (typeof value !== 'string' || !INSTANT_PATTERN.test(value)) return false;
  const normalized = `${value.slice(0, 19)}.${value.slice(20, 23)}Z`;
  return !Number.isNaN(Date.parse(normalized));
}

/** 严格按冻结 schema 的正 BIGINT 十进制字符串语义校验（不丢精度，不使用 number） */
function parsePositiveBigint(value: unknown): bigint | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length < 1 || value.length > 19) return undefined;
  if (!/^[0-9]+$/.test(value)) return undefined;
  if (value.startsWith('0')) return undefined;
  const parsed = BigInt(value);
  if (parsed <= BigInt(0) || parsed > BIGINT_MAX) return undefined;
  return parsed;
}

/* -------------------------------------------------------------------------- */
/* request validation                                                         */
/* -------------------------------------------------------------------------- */

export interface ValidationIssue {
  path: string;
  message: string;
}

const ROOT_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'payload',
];
const PAYLOAD_KEYS: readonly string[] = [
  'pieceControl',
  'sourceInputRevisionId',
  'actualStateOperatorId',
  'handedAt',
  'handover',
];
const PIECE_CONTROL_KEYS: readonly string[] = ['id', 'expectedVersion'];
const CONFIRMED_HANDOVER_KEYS: readonly string[] = [
  'kind',
  'toKeeperId',
  'toStorageLocationId',
  'receiptInputRevisionId',
];
const PENDING_HANDOVER_KEYS: readonly string[] = [
  'kind',
  'intendedKeeperId',
  'intendedStorageLocationId',
];

function joinPath(basePath: string, key: string): string {
  return basePath === '' ? `/${key}` : `${basePath}/${key}`;
}

function checkAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  basePath: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push({ path: joinPath(basePath, key), message: 'unknown property (additionalProperties: false)' });
    }
  }
}

/**
 * 校验并归一化冻结契约 quality.samplePiece.transferCustody.request
 * 非法输入一律抛 VALIDATION_ERROR(400)，不产生任何副作用。
 */
export function validateTransferCustodyRequest(raw: unknown): TransferCustodyRequest {
  if (!isPlainObject(raw)) {
    throw new TransferCustodyError('VALIDATION_ERROR', 400, 'request body must be a JSON object', {
      issues: [{ path: '', message: 'must be an object' }],
    });
  }

  const issues: ValidationIssue[] = [];
  checkAllowedKeys(raw, ROOT_KEYS, '', issues);

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '/schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }

  const idempotencyKey = raw.idempotencyKey;
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    issues.push({ path: '/idempotencyKey', message: 'must be a string of 1..128 characters' });
  }

  const businessDate = raw.businessDate;
  if (!isIsoDate(businessDate)) {
    issues.push({ path: '/businessDate', message: 'must be an ISO date (YYYY-MM-DD)' });
  }

  const reason = raw.reason;
  if (typeof reason !== 'string' || reason.length < 1 || reason.length > 2000) {
    issues.push({ path: '/reason', message: 'must be a string of 1..2000 characters' });
  }

  const payload = raw.payload;
  if (!isPlainObject(payload)) {
    issues.push({ path: '/payload', message: 'must be an object' });
  } else {
    checkAllowedKeys(payload, PAYLOAD_KEYS, '/payload', issues);

    const pieceControl = payload.pieceControl;
    if (!isPlainObject(pieceControl)) {
      issues.push({ path: '/payload/pieceControl', message: 'must be an object' });
    } else {
      checkAllowedKeys(pieceControl, PIECE_CONTROL_KEYS, '/payload/pieceControl', issues);
      if (!isUuid(pieceControl.id)) {
        issues.push({ path: '/payload/pieceControl/id', message: 'must be a uuid' });
      }
      if (parsePositiveBigint(pieceControl.expectedVersion) === undefined) {
        issues.push({
          path: '/payload/pieceControl/expectedVersion',
          message: 'must be a positive BIGINT decimal string (no leading zero, <= 9223372036854775807)',
        });
      }
    }

    if (!isUuid(payload.sourceInputRevisionId)) {
      issues.push({ path: '/payload/sourceInputRevisionId', message: 'must be a uuid' });
    }
    if (!isUuid(payload.actualStateOperatorId)) {
      issues.push({ path: '/payload/actualStateOperatorId', message: 'must be a uuid' });
    }
    if (!isMicrosecondInstant(payload.handedAt)) {
      issues.push({
        path: '/payload/handedAt',
        message: 'must be an RFC3339 instant with microsecond precision (YYYY-MM-DDTHH:mm:ss.ffffffZ)',
      });
    }

    const handover = payload.handover;
    if (!isPlainObject(handover)) {
      issues.push({ path: '/payload/handover', message: 'must be an object' });
    } else if (handover.kind === 'confirmed_storage') {
      checkAllowedKeys(handover, CONFIRMED_HANDOVER_KEYS, '/payload/handover', issues);
      if (!isUuid(handover.toKeeperId)) {
        issues.push({ path: '/payload/handover/toKeeperId', message: 'must be a uuid' });
      }
      if (!isUuid(handover.toStorageLocationId)) {
        issues.push({ path: '/payload/handover/toStorageLocationId', message: 'must be a uuid' });
      }
      if (!isUuid(handover.receiptInputRevisionId)) {
        issues.push({ path: '/payload/handover/receiptInputRevisionId', message: 'must be a uuid' });
      }
    } else if (handover.kind === 'pending_handover') {
      checkAllowedKeys(handover, PENDING_HANDOVER_KEYS, '/payload/handover', issues);
      if (!isNullableUuid(handover.intendedKeeperId)) {
        issues.push({ path: '/payload/handover/intendedKeeperId', message: 'must be a uuid or null' });
      }
      if (!isNullableUuid(handover.intendedStorageLocationId)) {
        issues.push({ path: '/payload/handover/intendedStorageLocationId', message: 'must be a uuid or null' });
      }
    } else {
      issues.push({
        path: '/payload/handover/kind',
        message: 'must be "confirmed_storage" or "pending_handover"',
      });
    }
  }

  if (issues.length > 0) {
    throw new TransferCustodyError('VALIDATION_ERROR', 400, 'request schema validation failed', { issues });
  }

  const safePayload = payload as Record<string, unknown>;
  const pieceControlRaw = safePayload.pieceControl as Record<string, unknown>;
  const handoverRaw = safePayload.handover as Record<string, unknown>;

  const intendedKeeperId = handoverRaw.intendedKeeperId;
  const intendedStorageLocationId = handoverRaw.intendedStorageLocationId;

  const handover: Handover =
    handoverRaw.kind === 'confirmed_storage'
      ? {
          kind: 'confirmed_storage',
          toKeeperId: handoverRaw.toKeeperId as string,
          toStorageLocationId: handoverRaw.toStorageLocationId as string,
          receiptInputRevisionId: handoverRaw.receiptInputRevisionId as string,
        }
      : {
          kind: 'pending_handover',
          intendedKeeperId: typeof intendedKeeperId === 'string' ? intendedKeeperId : null,
          intendedStorageLocationId:
            typeof intendedStorageLocationId === 'string' ? intendedStorageLocationId : null,
        };

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey as string,
    businessDate: businessDate as string,
    reason: reason as string,
    payload: {
      pieceControl: {
        id: pieceControlRaw.id as string,
        expectedVersion: pieceControlRaw.expectedVersion as string,
      },
      sourceInputRevisionId: safePayload.sourceInputRevisionId as string,
      actualStateOperatorId: safePayload.actualStateOperatorId as string,
      handedAt: safePayload.handedAt as string,
      handover,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* repo                                                                       */
/* -------------------------------------------------------------------------- */

export type CustodyState = 'in_lab' | 'pending_handover' | 'confirmed_storage';

export interface PieceControlRecord {
  id: string;
  pieceId: string;
  /** 乐观锁版本，BIGINT 语义，全程 bigint，不经过 number */
  version: bigint;
  custodyState: CustodyState;
  keeperId: string | null;
  storageLocationId: string | null;
}

export interface CommitCustodyInput {
  pieceControlId: string;
  expectedVersion: bigint;
  handover: Handover;
  handedAt: string;
  actualStateOperatorId: string;
  sourceInputRevisionId: string;
  businessDate: string;
  reason: string;
  receiptId: string;
  idempotencyKey: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: TransferCustodyResponse;
}

export interface TransferCustodyRepo {
  getPieceControl(id: string): Promise<PieceControlRecord | undefined>;
  commitCustody(input: CommitCustodyInput): Promise<PieceControlRecord>;
  findIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  saveIdempotencyRecord(record: IdempotencyRecord): Promise<void>;
}

/** 内存实现：用于本地运行/测试；真库实现只需满足 TransferCustodyRepo。 */
export class InMemoryTransferCustodyRepo implements TransferCustodyRepo {
  private readonly pieces = new Map<string, PieceControlRecord>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  seedPieceControl(record: PieceControlRecord): void {
    this.pieces.set(record.id, { ...record });
  }

  async getPieceControl(id: string): Promise<PieceControlRecord | undefined> {
    const record = this.pieces.get(id);
    return record === undefined ? undefined : { ...record };
  }

  async commitCustody(input: CommitCustodyInput): Promise<PieceControlRecord> {
    const current = this.pieces.get(input.pieceControlId);
    if (current === undefined) {
      throw new TransferCustodyError(
        'PIECE_NOT_FOUND',
        404,
        `sample piece control ${input.pieceControlId} not found`,
        { pieceControlId: input.pieceControlId },
      );
    }
    if (current.version !== input.expectedVersion) {
      throw new TransferCustodyError(
        'VERSION_CONFLICT',
        409,
        `sample piece control ${input.pieceControlId} version conflict`,
        { expectedVersion: input.expectedVersion.toString(), actualVersion: current.version.toString() },
      );
    }
    const next: PieceControlRecord = {
      id: current.id,
      pieceId: current.pieceId,
      version: current.version + BigInt(1),
      custodyState:
        input.handover.kind === 'confirmed_storage' ? 'confirmed_storage' : 'pending_handover',
      keeperId:
        input.handover.kind === 'confirmed_storage'
          ? input.handover.toKeeperId
          : input.handover.intendedKeeperId,
      storageLocationId:
        input.handover.kind === 'confirmed_storage'
          ? input.handover.toStorageLocationId
          : input.handover.intendedStorageLocationId,
    };
    this.pieces.set(next.id, next);
    return { ...next };
  }

  async findIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    return this.idempotency.get(idempotencyKey);
  }

  async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.idempotencyKey, record);
  }
}

/* -------------------------------------------------------------------------- */
/* helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** 把 Date 渲染成冻结契约要求的微秒精度 instant。 */
export function formatInstant(date: Date): string {
  const iso = date.toISOString();
  const dot = iso.indexOf('.');
  const millis = iso.slice(dot + 1, dot + 4);
  return `${iso.slice(0, dot)}.${millis}000Z`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const body = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',');
  return `{${body}}`;
}

function hashRequest(request: TransferCustodyRequest): string {
  return createHash('sha256').update(stableStringify(request), 'utf8').digest('hex');
}

function markReplayed(response: TransferCustodyResponse): TransferCustodyResponse {
  return { ...response, receipt: { ...response.receipt, replayed: true } };
}

/* -------------------------------------------------------------------------- */
/* handler + service                                                          */
/* -------------------------------------------------------------------------- */

export interface TransferCustodyDeps {
  repo?: TransferCustodyRepo;
  clock?: () => Date;
  newId?: () => string;
}

export interface TransferCustodyHandler {
  handle(raw: unknown): Promise<TransferCustodyResponse>;
  repo: TransferCustodyRepo;
}

export function createTransferCustodyHandler(deps: TransferCustodyDeps = {}): TransferCustodyHandler {
  const repo = deps.repo ?? new InMemoryTransferCustodyRepo();
  const clock = deps.clock ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  // 同一 idempotencyKey 的调用串行化，避免并发重复提交产生双写。
  const keyLocks = new Map<string, Promise<void>>();

  function withKeyLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = keyLocks.get(key) ?? Promise.resolve();
    const result = previous.then(work, work);
    const settled: Promise<void> = result.then(
      () => undefined,
      () => undefined,
    );
    keyLocks.set(key, settled);
    void settled.then(() => {
      if (keyLocks.get(key) === settled) keyLocks.delete(key);
    });
    return result;
  }

  async function execute(
    request: TransferCustodyRequest,
    requestHash: string,
  ): Promise<TransferCustodyResponse> {
    const existing = await repo.findIdempotencyRecord(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestHash !== requestHash) {
        throw new TransferCustodyError(
          'IDEMPOTENCY_CONFLICT',
          409,
          'idempotencyKey already used by a different request body',
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return markReplayed(existing.response);
    }

    const pieceControlId = request.payload.pieceControl.id;
    const pieceControl = await repo.getPieceControl(pieceControlId);
    if (pieceControl === undefined) {
      throw new TransferCustodyError(
        'PIECE_NOT_FOUND',
        404,
        `sample piece control ${pieceControlId} not found`,
        { pieceControlId },
      );
    }

    const expectedVersion = parsePositiveBigint(request.payload.pieceControl.expectedVersion);
    if (expectedVersion === undefined) {
      // 理论上已被入参校验拦截，此处为服务层兜底，保持错误码契约。
      throw new TransferCustodyError('VALIDATION_ERROR', 400, 'expectedVersion is not a positive BIGINT string', {
        issues: [{ path: '/payload/pieceControl/expectedVersion', message: 'invalid BIGINT decimal string' }],
      });
    }
    if (pieceControl.version !== expectedVersion) {
      throw new TransferCustodyError(
        'VERSION_CONFLICT',
        409,
        `sample piece control ${pieceControlId} version conflict`,
        { expectedVersion: expectedVersion.toString(), actualVersion: pieceControl.version.toString() },
      );
    }

    const receiptId = newId();
    const completedAt = formatInstant(clock());

    const committed = await repo.commitCustody({
      pieceControlId,
      expectedVersion,
      handover: request.payload.handover,
      handedAt: request.payload.handedAt,
      actualStateOperatorId: request.payload.actualStateOperatorId,
      sourceInputRevisionId: request.payload.sourceInputRevisionId,
      businessDate: request.businessDate,
      reason: request.reason,
      receiptId,
      idempotencyKey: request.idempotencyKey,
    });

    const response: TransferCustodyResponse = {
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
            objectType: 'quality_sample_piece_control',
            objectId: committed.id,
            revisionRef: { kind: 'cas', committedVersion: committed.version.toString() },
          },
        ],
      },
      result: {
        piece: {
          pieceId: committed.pieceId,
          controlId: committed.id,
          version: committed.version.toString(),
        },
      },
    };

    await repo.saveIdempotencyRecord({
      idempotencyKey: request.idempotencyKey,
      requestHash,
      response,
    });

    return response;
  }

  async function handle(raw: unknown): Promise<TransferCustodyResponse> {
    const request = validateTransferCustodyRequest(raw);
    const requestHash = hashRequest(request);
    return withKeyLock(request.idempotencyKey, () => execute(request, requestHash));
  }

  return { handle, repo };
}

/** 默认实例（进程内内存实现），供路由层直接挂载。 */
export const transferCustodyHandler: TransferCustodyHandler = createTransferCustodyHandler();
