import { randomUUID } from 'node:crypto';

/**
 * quality.measurementAttempt.cancelBeforeStart
 *
 * 业务：测量尝试在“未开始(not_started)”状态下取消。
 * 分层（同文件内）：
 *  - handler/parse：入参严格校验（additionalProperties=false 语义）+ 编排
 *  - service：幂等、CAS 版本校验、未开始状态校验、证据修订校验
 *  - repo：CancelBeforeStartStore 接口 + 内存实现（生产可替换为真实 DB 实现）
 * 事务边界：saveAttempt 与 saveReceipt 在同一业务事务内（本实现按顺序提交，失败则抛出）。
 */

export const COMMAND_CODE = 'quality.measurementAttempt.cancelBeforeStart' as const;
export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;
export const RESULT_KIND = 'measurement_cancel_recorded' as const;
/** 有符号 64 位正整数上限，对应契约中的 BIGINT 十进制字符串 */
export const MAX_BIGINT_VERSION = 9223372036854775807n;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_DECIMAL_PATTERN = /^[1-9][0-9]{0,18}$/;
const BUSINESS_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const ROOT_KEYS: readonly string[] = ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'];
const PAYLOAD_KEYS: readonly string[] = [
  'attemptControl',
  'sourceInputRevisionId',
  'actualStateOperatorId',
  'notStartedInputRevisionId',
  'dispatchFenceProofInputRevisionId',
];
const ATTEMPT_CONTROL_KEYS: readonly string[] = ['id', 'expectedVersion'];

/* ------------------------------------------------------------------ 错误码 */

export type CommandErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'STATE_CONFLICT'
  | 'EVIDENCE_MISSING'
  | 'EVIDENCE_MISMATCH';

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: CommandErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.details = details;
  }
}

/* -------------------------------------------------------------- 契约数据结构 */

export interface CancelBeforeStartAttemptControl {
  readonly id: string;
  readonly expectedVersion: string;
}

export interface CancelBeforeStartPayload {
  readonly attemptControl: CancelBeforeStartAttemptControl;
  readonly sourceInputRevisionId: string;
  readonly actualStateOperatorId: string;
  readonly notStartedInputRevisionId: string;
  readonly dispatchFenceProofInputRevisionId: string;
}

export interface CancelBeforeStartRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly payload: CancelBeforeStartPayload;
}

export type AffectedObjectType =
  | 'quality_sample_piece_control'
  | 'quality_sampling_collection_control'
  | 'quality_measurement_attempt_control'
  | 'approval_command_binding';

export interface CasRevisionRef {
  readonly kind: 'cas';
  readonly committedVersion: string;
}

export interface AffectedObject {
  readonly objectType: AffectedObjectType;
  readonly objectId: string;
  readonly revisionRef: CasRevisionRef;
}

export interface CancelBeforeStartReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: typeof RESULT_KIND;
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObject[];
}

export interface CancelledAttemptView {
  readonly attemptId: string;
  readonly controlId: string;
  readonly version: string;
}

export interface CancelBeforeStartResponse {
  readonly status: 'completed';
  readonly receipt: CancelBeforeStartReceipt;
  readonly result: {
    readonly attempt: CancelledAttemptView;
  };
}

/* -------------------------------------------------------------- 入参校验工具 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readObject(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new CommandError('INVALID_REQUEST', `${path} 必须是 JSON 对象`, { path });
  }
  return value;
}

function assertExactKeys(source: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      throw new CommandError('INVALID_REQUEST', `${path}.${key} 不是被允许的字段`, { path: `${path}.${key}` });
    }
  }
}

function readString(
  source: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = source[key];
  if (typeof value !== 'string') {
    throw new CommandError('INVALID_REQUEST', `${path}.${key} 必须是字符串`, { path: `${path}.${key}` });
  }
  if (value.length < minLength || value.length > maxLength) {
    throw new CommandError('INVALID_REQUEST', `${path}.${key} 长度必须在 ${minLength}..${maxLength} 之间`, {
      path: `${path}.${key}`,
      length: value.length,
    });
  }
  return value;
}

function readUuid(source: Record<string, unknown>, key: string, path: string): string {
  const value = readString(source, key, path, 36, 36);
  if (!UUID_PATTERN.test(value)) {
    throw new CommandError('INVALID_REQUEST', `${path}.${key} 必须是 UUID`, { path: `${path}.${key}` });
  }
  return value;
}

function readVersion(source: Record<string, unknown>, key: string, path: string): string {
  const value = readString(source, key, path, 1, 19);
  if (!POSITIVE_DECIMAL_PATTERN.test(value) || BigInt(value) > MAX_BIGINT_VERSION) {
    throw new CommandError('INVALID_REQUEST', `${path}.${key} 必须是正 BIGINT 的十进制字符串`, { path: `${path}.${key}` });
  }
  return value;
}

function isRealBusinessDate(value: string): boolean {
  if (!BUSINESS_DATE_PATTERN.test(value)) {
    return false;
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
  );
}

/** 严格的请求解析（handler 层），任何不合约字段都抛 INVALID_REQUEST。 */
export function parseCancelBeforeStartRequest(raw: unknown): CancelBeforeStartRequest {
  const root = readObject(raw, 'request');
  assertExactKeys(root, ROOT_KEYS, 'request');

  if (root.schemaVersion !== SCHEMA_VERSION) {
    throw new CommandError('INVALID_REQUEST', `request.schemaVersion 必须为 ${SCHEMA_VERSION}`, {
      path: 'request.schemaVersion',
    });
  }

  const idempotencyKey = readString(root, 'idempotencyKey', 'request', 1, 128);

  const businessDate = readString(root, 'businessDate', 'request', 10, 10);
  if (!isRealBusinessDate(businessDate)) {
    throw new CommandError('INVALID_REQUEST', 'request.businessDate 必须是合法的 YYYY-MM-DD 日期', {
      path: 'request.businessDate',
    });
  }

  const reason = readString(root, 'reason', 'request', 1, 2000);

  const payloadRaw = readObject(root.payload, 'request.payload');
  assertExactKeys(payloadRaw, PAYLOAD_KEYS, 'request.payload');

  const attemptControlRaw = readObject(payloadRaw.attemptControl, 'request.payload.attemptControl');
  assertExactKeys(attemptControlRaw, ATTEMPT_CONTROL_KEYS, 'request.payload.attemptControl');

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: {
      attemptControl: {
        id: readUuid(attemptControlRaw, 'id', 'request.payload.attemptControl'),
        expectedVersion: readVersion(attemptControlRaw, 'expectedVersion', 'request.payload.attemptControl'),
      },
      sourceInputRevisionId: readUuid(payloadRaw, 'sourceInputRevisionId', 'request.payload'),
      actualStateOperatorId: readUuid(payloadRaw, 'actualStateOperatorId', 'request.payload'),
      notStartedInputRevisionId: readUuid(payloadRaw, 'notStartedInputRevisionId', 'request.payload'),
      dispatchFenceProofInputRevisionId: readUuid(payloadRaw, 'dispatchFenceProofInputRevisionId', 'request.payload'),
    },
  };
}

/* -------------------------------------------------------------------- repo */

export type MeasurementAttemptStatus = 'not_started' | 'started' | 'cancelled';

export interface MeasurementAttemptRecord {
  readonly attemptId: string;
  readonly controlId: string;
  readonly version: string;
  readonly status: MeasurementAttemptStatus;
  readonly pieceControlId: string;
  readonly collectionControlId: string;
  readonly approvalBindingId: string;
}

export type InputRevisionKind = 'source_input' | 'not_started_proof' | 'dispatch_fence_proof';

export interface InputRevisionRecord {
  readonly id: string;
  readonly kind: InputRevisionKind;
  readonly attemptId: string;
}

export interface StoredReceipt {
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly response: CancelBeforeStartResponse;
}

export interface CancelBeforeStartStore {
  getAttempt(attemptId: string): Promise<MeasurementAttemptRecord | undefined>;
  saveAttempt(record: MeasurementAttemptRecord): Promise<void>;
  getInputRevision(revisionId: string): Promise<InputRevisionRecord | undefined>;
  getReceiptByIdempotencyKey(idempotencyKey: string): Promise<StoredReceipt | undefined>;
  saveReceipt(receipt: StoredReceipt): Promise<void>;
}

/** 内存实现，供测试/本地演示使用；生产替换为真实 DB 实现即可。 */
export class InMemoryCancelBeforeStartStore implements CancelBeforeStartStore {
  private readonly attempts = new Map<string, MeasurementAttemptRecord>();
  private readonly revisions = new Map<string, InputRevisionRecord>();
  private readonly receipts = new Map<string, StoredReceipt>();

  seedAttempt(record: MeasurementAttemptRecord): void {
    this.attempts.set(record.attemptId, { ...record });
  }

  seedInputRevision(record: InputRevisionRecord): void {
    this.revisions.set(record.id, { ...record });
  }

  dropInputRevision(revisionId: string): void {
    this.revisions.delete(revisionId);
  }

  receiptCount(): number {
    return this.receipts.size;
  }

  async getAttempt(attemptId: string): Promise<MeasurementAttemptRecord | undefined> {
    const found = this.attempts.get(attemptId);
    return found ? { ...found } : undefined;
  }

  async saveAttempt(record: MeasurementAttemptRecord): Promise<void> {
    this.attempts.set(record.attemptId, { ...record });
  }

  async getInputRevision(revisionId: string): Promise<InputRevisionRecord | undefined> {
    const found = this.revisions.get(revisionId);
    return found ? { ...found } : undefined;
  }

  async getReceiptByIdempotencyKey(idempotencyKey: string): Promise<StoredReceipt | undefined> {
    const found = this.receipts.get(idempotencyKey);
    if (!found) {
      return undefined;
    }
    return {
      idempotencyKey: found.idempotencyKey,
      requestFingerprint: found.requestFingerprint,
      response: found.response,
    };
  }

  async saveReceipt(receipt: StoredReceipt): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, receipt);
  }
}

/* ----------------------------------------------------------------- service */

export interface CancelBeforeStartDeps {
  readonly store: CancelBeforeStartStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const defaultNow = (): Date => new Date();
const defaultNewId = (): string => randomUUID();

/** 完成时间必须精确到微秒且以 Z 结尾：YYYY-MM-DDTHH:MM:SS.ffffffZ */
export function formatCompletedAt(date: Date): string {
  const milliseconds = date.getUTCMilliseconds().toString().padStart(3, '0');
  const base = date.toISOString().slice(0, 19);
  return `${base}.${milliseconds}000Z`;
}

function incrementVersion(version: string): string {
  return (BigInt(version) + 1n).toString();
}

/** 幂等指纹：字段顺序固定，避免 JSON 键序导致的假冲突。 */
function fingerprintRequest(request: CancelBeforeStartRequest): string {
  return JSON.stringify({
    schemaVersion: request.schemaVersion,
    idempotencyKey: request.idempotencyKey,
    businessDate: request.businessDate,
    reason: request.reason,
    payload: {
      attemptControl: {
        id: request.payload.attemptControl.id,
        expectedVersion: request.payload.attemptControl.expectedVersion,
      },
      sourceInputRevisionId: request.payload.sourceInputRevisionId,
      actualStateOperatorId: request.payload.actualStateOperatorId,
      notStartedInputRevisionId: request.payload.notStartedInputRevisionId,
      dispatchFenceProofInputRevisionId: request.payload.dispatchFenceProofInputRevisionId,
    },
  });
}

function buildAffectedObjects(attempt: MeasurementAttemptRecord, committedVersion: string): AffectedObject[] {
  const revisionRef: CasRevisionRef = { kind: 'cas', committedVersion };
  return [
    { objectType: 'quality_measurement_attempt_control', objectId: attempt.controlId, revisionRef },
    { objectType: 'quality_sample_piece_control', objectId: attempt.pieceControlId, revisionRef },
    { objectType: 'quality_sampling_collection_control', objectId: attempt.collectionControlId, revisionRef },
    { objectType: 'approval_command_binding', objectId: attempt.approvalBindingId, revisionRef },
  ];
}

function buildReplayResponse(stored: CancelBeforeStartResponse): CancelBeforeStartResponse {
  return {
    status: 'completed',
    receipt: { ...stored.receipt, replayed: true },
    result: { attempt: { ...stored.result.attempt } },
  };
}

async function assertRevision(
  store: CancelBeforeStartStore,
  revisionId: string,
  expectedKind: InputRevisionKind,
  attemptId: string,
): Promise<void> {
  const revision = await store.getInputRevision(revisionId);
  if (!revision) {
    throw new CommandError('EVIDENCE_MISSING', `输入证据修订 ${revisionId} 不存在`, { revisionId });
  }
  if (revision.kind !== expectedKind) {
    throw new CommandError('EVIDENCE_MISMATCH', `输入证据修订 ${revisionId} 类型不匹配`, {
      revisionId,
      expectedKind,
      actualKind: revision.kind,
    });
  }
  if (revision.attemptId !== attemptId) {
    throw new CommandError('EVIDENCE_MISMATCH', `输入证据修订 ${revisionId} 不属于该测量尝试`, {
      revisionId,
      attemptId,
      actualAttemptId: revision.attemptId,
    });
  }
}

/**
 * 主入口（= handler）：校验 → 幂等命中 → 状态/CAS → 证据 → 落库 → 回执。
 */
export async function cancelBeforeStart(
  raw: unknown,
  deps: CancelBeforeStartDeps,
): Promise<CancelBeforeStartResponse> {
  const request = parseCancelBeforeStartRequest(raw);
  const store = deps.store;
  const now = deps.now ?? defaultNow;
  const newId = deps.newId ?? defaultNewId;
  const fingerprint = fingerprintRequest(request);

  // 1) 幂等：同一 idempotencyKey 直接回放
  const existing = await store.getReceiptByIdempotencyKey(request.idempotencyKey);
  if (existing) {
    if (existing.requestFingerprint !== fingerprint) {
      throw new CommandError('IDEMPOTENCY_CONFLICT', '同一幂等键提交了不同的请求内容', {
        idempotencyKey: request.idempotencyKey,
      });
    }
    return buildReplayResponse(existing.response);
  }

  // 2) 目标对象存在性 + 状态 + 乐观锁
  const attemptId = request.payload.attemptControl.id;
  const attempt = await store.getAttempt(attemptId);
  if (!attempt) {
    throw new CommandError('NOT_FOUND', `测量尝试 ${attemptId} 不存在`, { attemptId });
  }
  if (attempt.status === 'cancelled') {
    throw new CommandError('STATE_CONFLICT', '该测量尝试已取消，不能重复取消', { attemptId, status: attempt.status });
  }
  if (attempt.status !== 'not_started') {
    throw new CommandError('STATE_CONFLICT', '测量已开始，不能在开始前取消', { attemptId, status: attempt.status });
  }
  if (attempt.version !== request.payload.attemptControl.expectedVersion) {
    throw new CommandError('VERSION_CONFLICT', '测量尝试版本已变化，请重新读取后再提交', {
      attemptId,
      expectedVersion: request.payload.attemptControl.expectedVersion,
      actualVersion: attempt.version,
    });
  }

  // 3) 证据修订：源输入 / 未开始证明 / 派工围栏证明
  await assertRevision(store, request.payload.sourceInputRevisionId, 'source_input', attemptId);
  await assertRevision(store, request.payload.notStartedInputRevisionId, 'not_started_proof', attemptId);
  await assertRevision(
    store,
    request.payload.dispatchFenceProofInputRevisionId,
    'dispatch_fence_proof',
    attemptId,
  );

  // 4) 提交：CAS 递增版本 + 落回执
  const committedVersion = incrementVersion(attempt.version);
  const response: CancelBeforeStartResponse = {
    status: 'completed',
    receipt: {
      receiptId: newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: RESULT_KIND,
      completedAt: formatCompletedAt(now()),
      replayed: false,
      affectedObjects: buildAffectedObjects(attempt, committedVersion),
    },
    result: {
      attempt: {
        attemptId: attempt.attemptId,
        controlId: attempt.controlId,
        version: committedVersion,
      },
    },
  };

  await store.saveAttempt({
    ...attempt,
    status: 'cancelled',
    version: committedVersion,
  });
  await store.saveReceipt({
    idempotencyKey: request.idempotencyKey,
    requestFingerprint: fingerprint,
    response,
  });

  return response;
}

/** API 入口别名，便于路由层按 handler 命名挂载。 */
export const handleCancelBeforeStart = cancelBeforeStart;
