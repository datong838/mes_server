import { createHash, randomUUID } from 'node:crypto';

/** 冻结契约常量（schema 只读，不得修改） */
export const SCHEMA_VERSION = 'u21-physical-sampling.1' as const;
export const AMENDMENT_SCHEMA_VERSION = 'quality.collection-amendment.1' as const;
export const COMMAND_CODE = 'quality.samplingCollection.appendAmendment' as const;
export const RESULT_KIND = 'sampling_amendment_recorded' as const;

const MAX_REVISION_NO = 2147483647;
const MAX_BIGINT_DECIMAL = BigInt('9223372036854775807');
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;

/** 统一错误码 */
export type AppendAmendmentErrorCode =
  | 'INVALID_ARGUMENT'
  | 'COLLECTION_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'AMENDMENT_CHAIN_CONFLICT';

export class AppendAmendmentError extends Error {
  readonly code: AppendAmendmentErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: AppendAmendmentErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppendAmendmentError';
    this.code = code;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* 契约类型                                                            */
/* ------------------------------------------------------------------ */

export interface DescriptionSupplementAmendment {
  schemaVersion: typeof AMENDMENT_SCHEMA_VERSION;
  kind: 'description_supplement';
  reason: string;
  sourceInputRevisionId: string;
  approvalBindingId: string;
  impactSnapshotId: string;
  description: string;
}

export interface CollectorEvidenceCorrectionAmendment {
  schemaVersion: typeof AMENDMENT_SCHEMA_VERSION;
  kind: 'collector_evidence_correction';
  reason: string;
  sourceInputRevisionId: string;
  approvalBindingId: string;
  impactSnapshotId: string;
  originalCollectorId: string;
  correctedCollectorId: string;
}

export type Amendment = DescriptionSupplementAmendment | CollectorEvidenceCorrectionAmendment;

export interface PreviousAmendmentRef {
  id: string;
  revisionNo: number;
}

export interface CollectionControlRef {
  id: string;
  expectedVersion: string;
}

export interface AppendAmendmentRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    collectionControl: CollectionControlRef;
    previousAmendment: PreviousAmendmentRef | null;
    amendment: Amendment;
  };
}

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

export interface AppendAmendmentReceipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: typeof RESULT_KIND;
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface AppendAmendmentResult {
  collectionId: string;
  amendmentId: string;
  revisionNo: number;
  previousAmendmentId: string | null;
  contentDigest: string;
}

export interface AppendAmendmentResponse {
  status: 'completed';
  receipt: AppendAmendmentReceipt;
  result: AppendAmendmentResult;
}

/* ------------------------------------------------------------------ */
/* 入参校验（handler 层）                                              */
/* ------------------------------------------------------------------ */

function invalid(message: string): never {
  throw new AppendAmendmentError('INVALID_ARGUMENT', message);
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid(`${path} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      invalid(`${path} 存在未定义的属性 "${key}"`);
    }
  }
}

function requireString(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    invalid(`${path} 必须是字符串`);
  }
  if (value.length < min || value.length > max) {
    invalid(`${path} 长度必须在 ${min} 到 ${max} 之间`);
  }
  return value;
}

function requireUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    invalid(`${path} 必须是 uuid`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, path: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    invalid(`${path} 必须是 1 到 ${max} 之间的整数`);
  }
  return value;
}

function requireBusinessDate(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    invalid(`${path} 必须是 YYYY-MM-DD 格式的日期`);
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    invalid(`${path} 不是合法日期`);
  }
  return value;
}

function requirePositiveBigintString(value: unknown, path: string): string {
  if (typeof value !== 'string' || !POSITIVE_BIGINT_PATTERN.test(value)) {
    invalid(`${path} 必须是正的 BIGINT 十进制字符串`);
  }
  if (BigInt(value) > MAX_BIGINT_DECIMAL) {
    invalid(`${path} 超出 BIGINT 取值范围`);
  }
  return value;
}

function parsePreviousAmendment(value: unknown, path: string): PreviousAmendmentRef | null {
  if (value === undefined || value === null) {
    return null;
  }
  const obj = requireObject(value, path);
  assertAllowedKeys(obj, ['id', 'revisionNo'], path);
  return {
    id: requireUuid(obj.id, `${path}.id`),
    revisionNo: requirePositiveInteger(obj.revisionNo, `${path}.revisionNo`, MAX_REVISION_NO),
  };
}

function parseAmendment(value: unknown, path: string): Amendment {
  const obj = requireObject(value, path);
  const rawSchemaVersion = requireString(obj.schemaVersion, `${path}.schemaVersion`, 1, 64);
  if (rawSchemaVersion !== AMENDMENT_SCHEMA_VERSION) {
    invalid(`${path}.schemaVersion 必须为 "${AMENDMENT_SCHEMA_VERSION}"`);
  }

  const rawKind = obj.kind;
  if (typeof rawKind !== 'string') {
    invalid(`${path}.kind 必须是字符串`);
  }

  if (rawKind === 'description_supplement') {
    assertAllowedKeys(
      obj,
      [
        'schemaVersion',
        'kind',
        'reason',
        'sourceInputRevisionId',
        'approvalBindingId',
        'impactSnapshotId',
        'description',
      ],
      path,
    );
    const amendment: DescriptionSupplementAmendment = {
      schemaVersion: AMENDMENT_SCHEMA_VERSION,
      kind: 'description_supplement',
      reason: requireString(obj.reason, `${path}.reason`, 1, 2000),
      sourceInputRevisionId: requireUuid(obj.sourceInputRevisionId, `${path}.sourceInputRevisionId`),
      approvalBindingId: requireUuid(obj.approvalBindingId, `${path}.approvalBindingId`),
      impactSnapshotId: requireUuid(obj.impactSnapshotId, `${path}.impactSnapshotId`),
      description: requireString(obj.description, `${path}.description`, 1, 2000),
    };
    return amendment;
  }

  if (rawKind === 'collector_evidence_correction') {
    assertAllowedKeys(
      obj,
      [
        'schemaVersion',
        'kind',
        'reason',
        'sourceInputRevisionId',
        'approvalBindingId',
        'impactSnapshotId',
        'originalCollectorId',
        'correctedCollectorId',
      ],
      path,
    );
    const amendment: CollectorEvidenceCorrectionAmendment = {
      schemaVersion: AMENDMENT_SCHEMA_VERSION,
      kind: 'collector_evidence_correction',
      reason: requireString(obj.reason, `${path}.reason`, 1, 2000),
      sourceInputRevisionId: requireUuid(obj.sourceInputRevisionId, `${path}.sourceInputRevisionId`),
      approvalBindingId: requireUuid(obj.approvalBindingId, `${path}.approvalBindingId`),
      impactSnapshotId: requireUuid(obj.impactSnapshotId, `${path}.impactSnapshotId`),
      originalCollectorId: requireUuid(obj.originalCollectorId, `${path}.originalCollectorId`),
      correctedCollectorId: requireUuid(obj.correctedCollectorId, `${path}.correctedCollectorId`),
    };
    return amendment;
  }

  return invalid(`${path}.kind 不受支持：${rawKind}`);
}

export function parseAppendAmendmentRequest(input: unknown): AppendAmendmentRequest {
  const root = requireObject(input, 'request');
  assertAllowedKeys(root, ['schemaVersion', 'idempotencyKey', 'businessDate', 'reason', 'payload'], 'request');

  const rawSchemaVersion = requireString(root.schemaVersion, 'request.schemaVersion', 1, 64);
  if (rawSchemaVersion !== SCHEMA_VERSION) {
    invalid(`request.schemaVersion 必须为 "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = requireString(root.idempotencyKey, 'request.idempotencyKey', 1, 128);
  const businessDate = requireBusinessDate(root.businessDate, 'request.businessDate');
  const reason = requireString(root.reason, 'request.reason', 1, 2000);

  const payload = requireObject(root.payload, 'request.payload');
  assertAllowedKeys(payload, ['collectionControl', 'previousAmendment', 'amendment'], 'request.payload');

  const control = requireObject(payload.collectionControl, 'request.payload.collectionControl');
  assertAllowedKeys(control, ['id', 'expectedVersion'], 'request.payload.collectionControl');
  const collectionControl: CollectionControlRef = {
    id: requireUuid(control.id, 'request.payload.collectionControl.id'),
    expectedVersion: requirePositiveBigintString(
      control.expectedVersion,
      'request.payload.collectionControl.expectedVersion',
    ),
  };

  const previousAmendment = parsePreviousAmendment(
    payload.previousAmendment,
    'request.payload.previousAmendment',
  );
  const amendment = parseAmendment(payload.amendment, 'request.payload.amendment');

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    businessDate,
    reason,
    payload: { collectionControl, previousAmendment, amendment },
  };
}

/* ------------------------------------------------------------------ */
/* 摘要 / 规范化                                                        */
/* ------------------------------------------------------------------ */

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${entries.join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function fingerprintOf(request: AppendAmendmentRequest): string {
  return sha256Hex(canonicalize(request));
}

function formatCompletedAt(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new AppendAmendmentError('INVALID_ARGUMENT', '时钟返回了非法时间');
  }
  const iso = date.toISOString();
  const dotIndex = iso.indexOf('.');
  const base = iso.slice(0, dotIndex);
  const millis = iso.slice(dotIndex + 1, dotIndex + 4);
  return `${base}.${millis}000Z`;
}

/* ------------------------------------------------------------------ */
/* repo 层（数据访问）                                                  */
/* ------------------------------------------------------------------ */

export interface CollectionControlRecord {
  readonly id: string;
  readonly version: string;
  readonly currentAmendmentId: string | null;
  readonly currentRevisionNo: number;
}

export interface CollectionAmendmentRecord {
  readonly id: string;
  readonly collectionId: string;
  readonly revisionNo: number;
  readonly previousAmendmentId: string | null;
  readonly contentDigest: string;
  readonly amendment: Amendment;
  readonly committedAt: string;
}

export interface ApplyAmendmentInput {
  readonly collectionId: string;
  readonly expectedVersion: string;
  readonly amendmentId: string;
  readonly revisionNo: number;
  readonly previousAmendmentId: string | null;
  readonly contentDigest: string;
  readonly amendment: Amendment;
  readonly committedAt: string;
}

export interface SamplingCollectionRepo {
  findCollection(collectionId: string): Promise<CollectionControlRecord | undefined>;
  applyAmendment(input: ApplyAmendmentInput): Promise<CollectionControlRecord>;
  listAmendments(collectionId: string): Promise<CollectionAmendmentRecord[]>;
}

export class InMemorySamplingCollectionRepo implements SamplingCollectionRepo {
  private readonly collections = new Map<string, CollectionControlRecord>();
  private readonly amendments = new Map<string, CollectionAmendmentRecord[]>();

  seed(record: CollectionControlRecord): void {
    this.collections.set(record.id, { ...record });
  }

  async findCollection(collectionId: string): Promise<CollectionControlRecord | undefined> {
    const found = this.collections.get(collectionId);
    return found === undefined ? undefined : { ...found };
  }

  async applyAmendment(input: ApplyAmendmentInput): Promise<CollectionControlRecord> {
    const current = this.collections.get(input.collectionId);
    if (current === undefined) {
      throw new AppendAmendmentError(
        'COLLECTION_NOT_FOUND',
        `采样控制对象不存在：${input.collectionId}`,
      );
    }
    if (current.version !== input.expectedVersion) {
      throw new AppendAmendmentError(
        'VERSION_CONFLICT',
        `版本冲突：期望 ${input.expectedVersion}，当前 ${current.version}`,
      );
    }

    const nextVersion = (BigInt(current.version) + BigInt(1)).toString();
    const updated: CollectionControlRecord = {
      id: current.id,
      version: nextVersion,
      currentAmendmentId: input.amendmentId,
      currentRevisionNo: input.revisionNo,
    };
    this.collections.set(updated.id, updated);

    const history = this.amendments.get(input.collectionId) ?? [];
    history.push({
      id: input.amendmentId,
      collectionId: input.collectionId,
      revisionNo: input.revisionNo,
      previousAmendmentId: input.previousAmendmentId,
      contentDigest: input.contentDigest,
      amendment: input.amendment,
      committedAt: input.committedAt,
    });
    this.amendments.set(input.collectionId, history);

    return { ...updated };
  }

  async listAmendments(collectionId: string): Promise<CollectionAmendmentRecord[]> {
    const history = this.amendments.get(collectionId) ?? [];
    return history.map((record) => ({ ...record }));
  }
}

/* ------------------------------------------------------------------ */
/* 幂等存储                                                             */
/* ------------------------------------------------------------------ */

export interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly response: AppendAmendmentResponse;
}

export interface IdempotencyStore {
  get(key: string): Promise<IdempotencyRecord | undefined>;
  put(key: string, record: IdempotencyRecord): Promise<void>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    return this.records.get(key);
  }

  async put(key: string, record: IdempotencyRecord): Promise<void> {
    this.records.set(key, record);
  }
}

/* ------------------------------------------------------------------ */
/* handler                                                              */
/* ------------------------------------------------------------------ */

export interface AppendAmendmentHandlerDeps {
  readonly repo: SamplingCollectionRepo;
  readonly idempotency: IdempotencyStore;
  readonly now?: () => Date;
  readonly generateId?: () => string;
}

export interface AppendAmendmentHandler {
  execute(input: unknown): Promise<AppendAmendmentResponse>;
}

export function createAppendAmendmentHandler(
  deps: AppendAmendmentHandlerDeps,
): AppendAmendmentHandler {
  const now = deps.now ?? ((): Date => new Date());
  const generateId = deps.generateId ?? ((): string => randomUUID());

  return {
    async execute(input: unknown): Promise<AppendAmendmentResponse> {
      // 1) 入参校验
      const request = parseAppendAmendmentRequest(input);
      const fingerprint = fingerprintOf(request);

      // 2) 幂等短路：同键同载荷 → 重放；同键不同载荷 → 拒绝
      const existing = await deps.idempotency.get(request.idempotencyKey);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw new AppendAmendmentError(
            'IDEMPOTENCY_KEY_REUSED',
            `幂等键 ${request.idempotencyKey} 已被不同载荷使用`,
          );
        }
        return {
          ...existing.response,
          receipt: { ...existing.response.receipt, replayed: true },
        };
      }

      // 3) 业务校验：存在性 + CAS + 修订链
      const collectionId = request.payload.collectionControl.id;
      const expectedVersion = request.payload.collectionControl.expectedVersion;
      const collection = await deps.repo.findCollection(collectionId);
      if (collection === undefined) {
        throw new AppendAmendmentError('COLLECTION_NOT_FOUND', `采样控制对象不存在：${collectionId}`);
      }
      if (collection.version !== expectedVersion) {
        throw new AppendAmendmentError(
          'VERSION_CONFLICT',
          `版本冲突：期望 ${expectedVersion}，当前 ${collection.version}`,
        );
      }

      const previous = request.payload.previousAmendment;
      const expectedAmendmentId = previous === null ? null : previous.id;
      const expectedRevisionNo = previous === null ? 0 : previous.revisionNo;
      if (
        (collection.currentAmendmentId ?? null) !== expectedAmendmentId ||
        (collection.currentRevisionNo ?? 0) !== expectedRevisionNo
      ) {
        throw new AppendAmendmentError(
          'AMENDMENT_CHAIN_CONFLICT',
          `修订链不匹配：当前 (${String(collection.currentAmendmentId)}, ${collection.currentRevisionNo})，请求 (${String(expectedAmendmentId)}, ${expectedRevisionNo})`,
        );
      }

      const revisionNo = expectedRevisionNo + 1;
      if (revisionNo > MAX_REVISION_NO) {
        throw new AppendAmendmentError('AMENDMENT_CHAIN_CONFLICT', '修订号已耗尽');
      }

      // 4) 落库
      const amendment = request.payload.amendment;
      const amendmentId = generateId();
      const contentDigest = sha256Hex(canonicalize(amendment));
      const completedAt = formatCompletedAt(now());

      const applied = await deps.repo.applyAmendment({
        collectionId,
        expectedVersion,
        amendmentId,
        revisionNo,
        previousAmendmentId: expectedAmendmentId,
        contentDigest,
        amendment,
        committedAt: completedAt,
      });

      const affectedObjects: AffectedObject[] = [
        {
          objectType: 'quality_sampling_collection_control',
          objectId: applied.id,
          revisionRef: { kind: 'cas', committedVersion: applied.version },
        },
        {
          objectType: 'approval_command_binding',
          objectId: amendment.approvalBindingId,
          revisionRef: { kind: 'cas', committedVersion: '1' },
        },
      ];

      const response: AppendAmendmentResponse = {
        status: 'completed',
        receipt: {
          receiptId: generateId(),
          commandCode: COMMAND_CODE,
          idempotencyKey: request.idempotencyKey,
          resultKind: RESULT_KIND,
          completedAt,
          replayed: false,
          affectedObjects,
        },
        result: {
          collectionId: applied.id,
          amendmentId,
          revisionNo,
          previousAmendmentId: expectedAmendmentId,
          contentDigest,
        },
      };

      await deps.idempotency.put(request.idempotencyKey, { fingerprint, response });
      return response;
    },
  };
}
