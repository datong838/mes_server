/**
 * quality.nonconformance.createDraft
 * 质量不符合项建立草稿 —— handler（入参校验 + 编排）/ service（业务规则）/ repo（内存实现）同文件分层。
 * 契约来源：cloud/contracts/schemas/quality.nonconformance.createDraft.{request,response}.schema.json（已冻结，只读）
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'quality.nonconformance.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;

/* ------------------------------------------------------------------ *
 * 错误模型：明确的错误码 + 字段级问题列表
 * ------------------------------------------------------------------ */

export type CreateDraftErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DEPENDENCY_NOT_FOUND'
  | 'DEPENDENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface FieldIssue {
  readonly path: string;
  readonly message: string;
}

export class CreateDraftError extends Error {
  readonly code: CreateDraftErrorCode;
  readonly issues: readonly FieldIssue[];

  constructor(code: CreateDraftErrorCode, message: string, issues: readonly FieldIssue[] = []) {
    super(message);
    this.name = 'CreateDraftError';
    this.code = code;
    this.issues = issues;
  }
}

/* ------------------------------------------------------------------ *
 * 冻结契约对应的 TypeScript 类型
 * ------------------------------------------------------------------ */

export interface ObjectRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface AffectedQuantity {
  readonly value: string;
  readonly uomId: string;
}

export interface CreateDraftPayload {
  readonly lot: ObjectRef;
  readonly inspection: ObjectRef;
  readonly defectCode: string;
  readonly affectedQuantity: AffectedQuantity;
  readonly evidenceRevisionIds: readonly string[];
  readonly description: string;
  readonly draftPolicyRevisionId: string;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef?: string;
  readonly dependencySnapshotId?: string;
  readonly payload: CreateDraftPayload;
}

export interface AffectedObjectSummary {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: number;
}

export interface CommandReceipt {
  readonly receiptId: string;
  readonly commandCode: typeof COMMAND_CODE;
  readonly idempotencyKey: string;
  readonly resultKind: 'draft';
  readonly completedAt: string;
  readonly replayed: boolean;
  readonly affectedObjects: readonly AffectedObjectSummary[];
}

export interface DraftResult {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly state: 'draft';
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CommandReceipt;
  readonly result: DraftResult;
}

/* ------------------------------------------------------------------ *
 * 输入校验（手写，零外部依赖，逐条对齐 JSON Schema 约束）
 * ------------------------------------------------------------------ */

type AddIssue = (path: string, message: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const QUANTITY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const ROOT_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
];

const PAYLOAD_KEYS: readonly string[] = [
  'lot',
  'inspection',
  'defectCode',
  'affectedQuantity',
  'evidenceRevisionIds',
  'description',
  'draftPolicyRevisionId',
];

function rejectExtraKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  add: AddIssue,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      add(prefix.length > 0 ? `${prefix}.${key}` : key, 'is not an allowed property');
    }
  }
}

function checkStringLen(
  value: unknown,
  path: string,
  min: number,
  max: number,
  required: boolean,
  add: AddIssue,
): string | undefined {
  if (value === undefined) {
    if (required) add(path, 'is required');
    return undefined;
  }
  if (typeof value !== 'string') {
    add(path, 'must be a string');
    return undefined;
  }
  if (value.length < min || value.length > max) {
    add(path, `length must be between ${min} and ${max} characters`);
    return undefined;
  }
  return value;
}

function checkUuid(value: unknown, path: string, required: boolean, add: AddIssue): string | undefined {
  if (value === undefined) {
    if (required) add(path, 'is required');
    return undefined;
  }
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    add(path, 'must be a UUID string');
    return undefined;
  }
  return value;
}

function checkDate(value: unknown, path: string, add: AddIssue): string | undefined {
  if (value === undefined) {
    add(path, 'is required');
    return undefined;
  }
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    add(path, 'must be a date string formatted as YYYY-MM-DD');
    return undefined;
  }
  const parts = value.split('-');
  const year = Number(parts[0] ?? '');
  const month = Number(parts[1] ?? '');
  const day = Number(parts[2] ?? '');
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    add(path, 'is not a real calendar date');
    return undefined;
  }
  return value;
}

function checkObjectRef(value: unknown, path: string, add: AddIssue): ObjectRef | undefined {
  if (value === undefined) {
    add(path, 'is required');
    return undefined;
  }
  if (!isRecord(value)) {
    add(path, 'must be an object');
    return undefined;
  }
  rejectExtraKeys(value, ['id', 'expectedVersion'], path, add);
  const id = checkUuid(value['id'], `${path}.id`, true, add);
  const rawVersion = value['expectedVersion'];
  let version: number | undefined;
  if (rawVersion === undefined) {
    add(`${path}.expectedVersion`, 'is required');
  } else if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 1) {
    add(`${path}.expectedVersion`, 'must be an integer >= 1');
  } else {
    version = rawVersion;
  }
  if (id === undefined || version === undefined) return undefined;
  return { id, expectedVersion: version };
}

function checkQuantity(value: unknown, path: string, add: AddIssue): AffectedQuantity | undefined {
  if (value === undefined) {
    add(path, 'is required');
    return undefined;
  }
  if (!isRecord(value)) {
    add(path, 'must be an object');
    return undefined;
  }
  rejectExtraKeys(value, ['value', 'uomId'], path, add);
  const rawValue = value['value'];
  let quantity: string | undefined;
  if (rawValue === undefined) {
    add(`${path}.value`, 'is required');
  } else if (typeof rawValue !== 'string' || !QUANTITY_RE.test(rawValue)) {
    add(`${path}.value`, 'must be a decimal string with at most 6 fraction digits');
  } else if (!(Number(rawValue) > 0)) {
    add(`${path}.value`, 'must be strictly greater than 0');
  } else {
    quantity = rawValue;
  }
  const uomId = checkUuid(value['uomId'], `${path}.uomId`, true, add);
  if (quantity === undefined || uomId === undefined) return undefined;
  return { value: quantity, uomId };
}

function checkUuidArray(value: unknown, path: string, add: AddIssue): string[] | undefined {
  if (value === undefined) {
    add(path, 'is required');
    return undefined;
  }
  if (!Array.isArray(value)) {
    add(path, 'must be an array');
    return undefined;
  }
  if (value.length < 1 || value.length > 500) {
    add(path, 'must contain between 1 and 500 items');
    return undefined;
  }
  const collected: string[] = [];
  let valid = true;
  value.forEach((item: unknown, index: number) => {
    const id = checkUuid(item, `${path}[${index}]`, true, add);
    if (id === undefined) {
      valid = false;
    } else {
      collected.push(id);
    }
  });
  return valid ? collected : undefined;
}

function collectIssues(input: unknown): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const add: AddIssue = (path, message) => {
    issues.push({ path, message });
  };

  if (!isRecord(input)) {
    add('$', 'request body must be a JSON object');
    return issues;
  }

  rejectExtraKeys(input, ROOT_KEYS, '', add);

  if (input['schemaVersion'] !== SCHEMA_VERSION) {
    add('schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  checkStringLen(input['idempotencyKey'], 'idempotencyKey', 1, 128, true, add);
  checkDate(input['businessDate'], 'businessDate', add);
  checkStringLen(input['reason'], 'reason', 1, 2000, true, add);
  checkUuid(input['approvalRef'], 'approvalRef', false, add);
  checkUuid(input['dependencySnapshotId'], 'dependencySnapshotId', false, add);

  const payload = input['payload'];
  if (!isRecord(payload)) {
    add('payload', 'is required and must be an object');
    return issues;
  }

  rejectExtraKeys(payload, PAYLOAD_KEYS, 'payload', add);
  checkObjectRef(payload['lot'], 'payload.lot', add);
  checkObjectRef(payload['inspection'], 'payload.inspection', add);
  checkStringLen(payload['defectCode'], 'payload.defectCode', 1, 2000, true, add);
  checkQuantity(payload['affectedQuantity'], 'payload.affectedQuantity', add);
  checkUuidArray(payload['evidenceRevisionIds'], 'payload.evidenceRevisionIds', add);
  checkStringLen(payload['description'], 'payload.description', 1, 2000, true, add);
  checkUuid(payload['draftPolicyRevisionId'], 'payload.draftPolicyRevisionId', true, add);

  return issues;
}

function toRequest(input: unknown): CreateDraftRequest {
  const body = input as Record<string, unknown>;
  const payload = body['payload'] as Record<string, unknown>;
  const lot = payload['lot'] as ObjectRef;
  const inspection = payload['inspection'] as ObjectRef;
  const quantity = payload['affectedQuantity'] as AffectedQuantity;
  const evidenceRevisionIds = payload['evidenceRevisionIds'] as string[];
  const approvalRef = body['approvalRef'];
  const dependencySnapshotId = body['dependencySnapshotId'];

  const request: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: body['idempotencyKey'] as string,
    businessDate: body['businessDate'] as string,
    reason: body['reason'] as string,
    payload: {
      lot: { id: lot.id, expectedVersion: lot.expectedVersion },
      inspection: { id: inspection.id, expectedVersion: inspection.expectedVersion },
      defectCode: payload['defectCode'] as string,
      affectedQuantity: { value: quantity.value, uomId: quantity.uomId },
      evidenceRevisionIds: [...evidenceRevisionIds],
      description: payload['description'] as string,
      draftPolicyRevisionId: payload['draftPolicyRevisionId'] as string,
    },
    ...(typeof approvalRef === 'string' ? { approvalRef } : {}),
    ...(typeof dependencySnapshotId === 'string' ? { dependencySnapshotId } : {}),
  };
  return request;
}

/* ------------------------------------------------------------------ *
 * 幂等指纹
 * ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

function fingerprintRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

/* ------------------------------------------------------------------ *
 * 数据访问层：草稿 + 幂等回执
 * ------------------------------------------------------------------ */

export interface StoredDraft {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly state: 'draft';
  /** 服务端时钟完成时间；businessDate 只表示经营日历，不决定 created_at 分区 */
  readonly createdAt: string;
  readonly businessDate: string;
  readonly idempotencyKey: string;
}

export interface SaveDraftInput {
  readonly draftId: string;
  readonly request: CreateDraftRequest;
  readonly completedAt: string;
}

export interface IdempotencyRecord {
  readonly requestFingerprint: string;
  readonly response: CreateDraftResponse;
}

export interface DraftRepository {
  findIdempotency(idempotencyKey: string): IdempotencyRecord | undefined;
  saveIdempotency(idempotencyKey: string, record: IdempotencyRecord): void;
  saveDraft(input: SaveDraftInput): StoredDraft;
  findDraft(draftId: string): StoredDraft | undefined;
}

export class InMemoryDraftRepository implements DraftRepository {
  private readonly drafts = new Map<string, StoredDraft>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();

  findIdempotency(idempotencyKey: string): IdempotencyRecord | undefined {
    return this.idempotency.get(idempotencyKey);
  }

  saveIdempotency(idempotencyKey: string, record: IdempotencyRecord): void {
    this.idempotency.set(idempotencyKey, record);
  }

  saveDraft(input: SaveDraftInput): StoredDraft {
    if (this.drafts.has(input.draftId)) {
      throw new CreateDraftError('INTERNAL_ERROR', `draft ${input.draftId} already exists`);
    }
    const draft: StoredDraft = {
      draftId: input.draftId,
      draftVersion: 1,
      state: 'draft',
      createdAt: input.completedAt,
      businessDate: input.request.businessDate,
      idempotencyKey: input.request.idempotencyKey,
    };
    this.drafts.set(draft.draftId, draft);
    return draft;
  }

  findDraft(draftId: string): StoredDraft | undefined {
    return this.drafts.get(draftId);
  }
}

/* ------------------------------------------------------------------ *
 * 跨对象读取：快照版本核验（服务端权威目录）
 * ------------------------------------------------------------------ */

export interface ReferenceObject {
  readonly objectType: string;
  readonly version: number;
}

export interface ReferenceDirectory {
  resolve(objectId: string): ReferenceObject | undefined;
}

export class InMemoryReferenceDirectory implements ReferenceDirectory {
  private readonly objects = new Map<string, ReferenceObject>();

  constructor(seed: ReadonlyArray<readonly [string, ReferenceObject]> = []) {
    for (const entry of seed) {
      this.objects.set(entry[0], { objectType: entry[1].objectType, version: entry[1].version });
    }
  }

  register(objectId: string, objectType: string, version: number): void {
    this.objects.set(objectId, { objectType, version });
  }

  resolve(objectId: string): ReferenceObject | undefined {
    return this.objects.get(objectId);
  }
}

function resolveReference(directory: ReferenceDirectory, ref: ObjectRef, path: string): ReferenceObject {
  const found = directory.resolve(ref.id);
  if (found === undefined) {
    throw new CreateDraftError('DEPENDENCY_NOT_FOUND', `${path}: object ${ref.id} is not visible`, [
      { path, message: 'referenced object not found' },
    ]);
  }
  if (found.version !== ref.expectedVersion) {
    throw new CreateDraftError(
      'DEPENDENCY_CONFLICT',
      `${path}: version conflict, expected ${ref.expectedVersion}, actual ${found.version}`,
      [{ path, message: `expectedVersion=${ref.expectedVersion}, actual=${found.version}` }],
    );
  }
  return found;
}

/* ------------------------------------------------------------------ *
 * Handler / Service 编排
 * ------------------------------------------------------------------ */

export type CreateDraftHandler = (input: unknown) => CreateDraftResponse;

export interface CreateDraftDeps {
  readonly repository?: DraftRepository;
  readonly references?: ReferenceDirectory;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function formatDateTime(value: Date): string {
  return value.toISOString();
}

export function createDraftHandler(deps: CreateDraftDeps = {}): CreateDraftHandler {
  const repository: DraftRepository = deps.repository ?? new InMemoryDraftRepository();
  const references: ReferenceDirectory = deps.references ?? new InMemoryReferenceDirectory();
  const now: () => Date = deps.now ?? (() => new Date());
  const newId: () => string = deps.newId ?? (() => randomUUID());

  return (input: unknown): CreateDraftResponse => {
    // 1) handler：入参校验
    const issues = collectIssues(input);
    if (issues.length > 0) {
      throw new CreateDraftError('VALIDATION_ERROR', 'request payload is invalid', issues);
    }
    const request = toRequest(input);
    const fingerprint = fingerprintRequest(request);

    // 2) service：幂等前置判定
    const stored = repository.findIdempotency(request.idempotencyKey);
    if (stored !== undefined) {
      if (stored.requestFingerprint !== fingerprint) {
        throw new CreateDraftError(
          'IDEMPOTENCY_CONFLICT',
          `idempotencyKey ${request.idempotencyKey} has already been used by a different command`,
          [{ path: 'idempotencyKey', message: 'conflicting payload for the same idempotency key' }],
        );
      }
      return {
        status: 'completed',
        receipt: { ...stored.response.receipt, replayed: true },
        result: stored.response.result,
      };
    }

    // 3) service：跨对象读取快照的版本核验
    const lotRef = resolveReference(references, request.payload.lot, 'payload.lot');
    const inspectionRef = resolveReference(references, request.payload.inspection, 'payload.inspection');

    // 4) repo：落库
    const completedAt = formatDateTime(now());
    const draft = repository.saveDraft({ draftId: newId(), request, completedAt });

    const response: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt: draft.createdAt,
        replayed: false,
        affectedObjects: [
          {
            objectType: 'quality.nonconformance.draft',
            objectId: draft.draftId,
            version: draft.draftVersion,
          },
          { objectType: lotRef.objectType, objectId: request.payload.lot.id, version: lotRef.version },
          {
            objectType: inspectionRef.objectType,
            objectId: request.payload.inspection.id,
            version: inspectionRef.version,
          },
        ],
      },
      result: { draftId: draft.draftId, draftVersion: draft.draftVersion, state: 'draft' },
    };

    repository.saveIdempotency(request.idempotencyKey, { requestFingerprint: fingerprint, response });
    return response;
  };
}

/** 默认实例：进程内内存仓储，供本地/契约校验直接调用 */
export const handleCreateDraft: CreateDraftHandler = createDraftHandler();
