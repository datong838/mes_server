/**
 * supplier.agreement.createDraft — 建立供应商价格能力协议修订草稿
 *
 * 分层说明：
 *  - handler：入参校验（严格对齐冻结 JSON Schema，additionalProperties=false）+ 编排 + 错误码
 *  - service：幂等回放判定、乐观锁 expectedVersion 校验、草稿与回执构建（本文件内串联）
 *  - repo：CreateDraftRepo 抽象；生产实现由外部注入，测试使用 InMemoryCreateDraftRepo
 */
import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'supplier.agreement.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const DRAFT_STATE = 'draft' as const;
export const DRAFT_OBJECT_TYPE = 'supplier.agreement.draft' as const;

/* ------------------------------------------------------------------ */
/* 契约类型（与冻结 request/response schema 一一对应）                 */
/* ------------------------------------------------------------------ */

export interface ObjectRef {
  readonly id: string;
  readonly expectedVersion: number;
}

export interface CreateDraftPayload {
  readonly supplier: ObjectRef;
  readonly specRevision: ObjectRef;
  readonly operationType: ObjectRef;
  readonly unitPrice: string;
  readonly currencyCode: string;
  readonly priceUom: ObjectRef;
  readonly normalCapacity: string;
  readonly maximumCapacity: string;
  readonly capacityUom: ObjectRef;
  readonly capacityPeriodDays: number;
  readonly leadDays: number;
}

export interface CreateDraftRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId: string;
  readonly payload: CreateDraftPayload;
}

export interface AffectedObject {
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
  readonly affectedObjects: readonly AffectedObject[];
}

export interface CreateDraftResult {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly state: typeof DRAFT_STATE;
}

export interface CreateDraftResponse {
  readonly status: 'completed';
  readonly receipt: CommandReceipt;
  readonly result: CreateDraftResult;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'OBJECT_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult =
  | { readonly ok: true; readonly value: CreateDraftResponse }
  | { readonly ok: false; readonly error: HandlerError };

/* ------------------------------------------------------------------ */
/* 校验基础工具                                                        */
/* ------------------------------------------------------------------ */

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UNIT_PRICE_RE = /^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,8})?$/;
const CAPACITY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkExactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, message: 'unknown property (additionalProperties: false)' });
    }
  }
}

function requireString(
  value: unknown,
  path: string,
  minLength: number,
  maxLength: number,
  issues: ValidationIssue[],
): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' });
    return undefined;
  }
  if (value.length < minLength) {
    issues.push({ path, message: `must be at least ${minLength} character(s)` });
    return undefined;
  }
  if (value.length > maxLength) {
    issues.push({ path, message: `must be at most ${maxLength} character(s)` });
    return undefined;
  }
  return value;
}

function requireInteger(
  value: unknown,
  path: string,
  minimum: number,
  issues: ValidationIssue[],
): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    issues.push({ path, message: 'must be an integer' });
    return undefined;
  }
  if (value < minimum) {
    issues.push({ path, message: `must be >= ${minimum}` });
    return undefined;
  }
  return value;
}

function requirePattern(
  value: unknown,
  path: string,
  pattern: RegExp,
  expected: string,
  issues: ValidationIssue[],
): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: `must be a string matching ${expected}` });
    return undefined;
  }
  if (!pattern.test(value)) {
    issues.push({ path, message: `must match ${expected} (got "${value}")` });
    return undefined;
  }
  return value;
}

function requireUuid(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  return requirePattern(value, path, UUID_RE, 'format "uuid"', issues);
}

function requireDate(value: unknown, path: string, issues: ValidationIssue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string in YYYY-MM-DD format' });
    return undefined;
  }
  if (!DATE_RE.test(value)) {
    issues.push({ path, message: 'must match format "date" (YYYY-MM-DD)' });
    return undefined;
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
    issues.push({ path, message: `not a real calendar date (got "${value}")` });
    return undefined;
  }
  return value;
}

function requireObjectRef(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): ObjectRef | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  checkExactKeys(value, ['id', 'expectedVersion'], path, issues);
  const id = requireUuid(value.id, `${path}.id`, issues);
  const expectedVersion = requireInteger(value.expectedVersion, `${path}.expectedVersion`, 1, issues);
  if (id === undefined || expectedVersion === undefined) return undefined;
  return { id, expectedVersion };
}

/** 把十进制字符串按固定小数位缩放成 bigint，用于容量比较（避免浮点误差）。 */
function toScaled(value: string, scale: number): bigint {
  const dot = value.indexOf('.');
  const intPart = dot === -1 ? value : value.slice(0, dot);
  const fracRaw = dot === -1 ? '' : value.slice(dot + 1);
  const frac = (fracRaw + '0'.repeat(scale)).slice(0, scale);
  return BigInt(`${intPart}${frac}`);
}

/* ------------------------------------------------------------------ */
/* payload / request 校验                                              */
/* ------------------------------------------------------------------ */

const PAYLOAD_KEYS = [
  'supplier',
  'specRevision',
  'operationType',
  'unitPrice',
  'currencyCode',
  'priceUom',
  'normalCapacity',
  'maximumCapacity',
  'capacityUom',
  'capacityPeriodDays',
  'leadDays',
] as const;

const REQUEST_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
] as const;

export function validatePayload(
  input: unknown,
  path: string,
  issues: ValidationIssue[],
): CreateDraftPayload | undefined {
  if (!isPlainObject(input)) {
    issues.push({ path, message: 'must be an object' });
    return undefined;
  }
  checkExactKeys(input, PAYLOAD_KEYS, path, issues);

  const supplier = requireObjectRef(input.supplier, `${path}.supplier`, issues);
  const specRevision = requireObjectRef(input.specRevision, `${path}.specRevision`, issues);
  const operationType = requireObjectRef(input.operationType, `${path}.operationType`, issues);
  const priceUom = requireObjectRef(input.priceUom, `${path}.priceUom`, issues);
  const capacityUom = requireObjectRef(input.capacityUom, `${path}.capacityUom`, issues);
  const unitPrice = requirePattern(
    input.unitPrice,
    `${path}.unitPrice`,
    UNIT_PRICE_RE,
    'decimal(12,8)',
    issues,
  );
  const currencyCode = requirePattern(
    input.currencyCode,
    `${path}.currencyCode`,
    CURRENCY_RE,
    'uppercase ISO-4217 currency code',
    issues,
  );
  const normalCapacity = requirePattern(
    input.normalCapacity,
    `${path}.normalCapacity`,
    CAPACITY_RE,
    'non-negative decimal(14,6)',
    issues,
  );
  const maximumCapacity = requirePattern(
    input.maximumCapacity,
    `${path}.maximumCapacity`,
    CAPACITY_RE,
    'non-negative decimal(14,6)',
    issues,
  );
  const capacityPeriodDays = requireInteger(
    input.capacityPeriodDays,
    `${path}.capacityPeriodDays`,
    1,
    issues,
  );
  const leadDays = requireInteger(input.leadDays, `${path}.leadDays`, 0, issues);

  if (normalCapacity !== undefined && maximumCapacity !== undefined) {
    if (toScaled(maximumCapacity, 6) < toScaled(normalCapacity, 6)) {
      issues.push({
        path: `${path}.maximumCapacity`,
        message: 'must be greater than or equal to normalCapacity',
      });
    }
  }

  if (
    supplier === undefined ||
    specRevision === undefined ||
    operationType === undefined ||
    priceUom === undefined ||
    capacityUom === undefined ||
    unitPrice === undefined ||
    currencyCode === undefined ||
    normalCapacity === undefined ||
    maximumCapacity === undefined ||
    capacityPeriodDays === undefined ||
    leadDays === undefined
  ) {
    return undefined;
  }

  return {
    supplier,
    specRevision,
    operationType,
    unitPrice,
    currencyCode,
    priceUom,
    normalCapacity,
    maximumCapacity,
    capacityUom,
    capacityPeriodDays,
    leadDays,
  };
}

export type ValidationResult =
  | { readonly ok: true; readonly request: CreateDraftRequest }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

export function validateRequest(input: unknown): ValidationResult {
  if (!isPlainObject(input)) {
    return { ok: false, issues: [{ path: '$', message: 'request body must be a JSON object' }] };
  }

  const issues: ValidationIssue[] = [];
  checkExactKeys(input, REQUEST_KEYS, '$', issues);

  if (input.schemaVersion !== SCHEMA_VERSION) {
    issues.push({ path: '$.schemaVersion', message: `must equal "${SCHEMA_VERSION}"` });
  }
  const idempotencyKey = requireString(input.idempotencyKey, '$.idempotencyKey', 1, 128, issues);
  const businessDate = requireDate(input.businessDate, '$.businessDate', issues);
  const reason = requireString(input.reason, '$.reason', 1, 2000, issues);
  const approvalRef = requireUuid(input.approvalRef, '$.approvalRef', issues);
  const dependencySnapshotId = requireUuid(
    input.dependencySnapshotId,
    '$.dependencySnapshotId',
    issues,
  );
  const payload = validatePayload(input.payload, '$.payload', issues);

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  if (
    idempotencyKey === undefined ||
    businessDate === undefined ||
    reason === undefined ||
    approvalRef === undefined ||
    dependencySnapshotId === undefined ||
    payload === undefined
  ) {
    return { ok: false, issues: [{ path: '$', message: 'request is incomplete' }] };
  }

  return {
    ok: true,
    request: {
      schemaVersion: SCHEMA_VERSION,
      idempotencyKey,
      businessDate,
      reason,
      approvalRef,
      dependencySnapshotId,
      payload,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 请求指纹（幂等键复用检测）                                          */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

export function hashRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request)).digest('hex');
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface ObjectVersionSeed {
  readonly objectType: string;
  readonly objectId: string;
  readonly version: number;
}

export interface DraftRecord {
  readonly draftId: string;
  readonly draftVersion: number;
  readonly businessDate: string;
  readonly reason: string;
  readonly approvalRef: string;
  readonly dependencySnapshotId: string;
  readonly idempotencyKey: string;
  readonly payload: CreateDraftPayload;
  readonly createdAt: Date;
}

export interface ReceiptRecord {
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly response: CreateDraftResponse;
}

export interface CreateDraftRepo {
  /** 读取业务对象当前版本；不存在返回 undefined。 */
  getObjectVersion(objectType: string, objectId: string): Promise<number | undefined>;
  /** 按幂等键读取历史回执。 */
  getReceipt(idempotencyKey: string): Promise<ReceiptRecord | undefined>;
  putReceipt(record: ReceiptRecord): Promise<void>;
  insertDraft(draft: DraftRecord): Promise<void>;
  listDrafts(): Promise<readonly DraftRecord[]>;
}

export class InMemoryCreateDraftRepo implements CreateDraftRepo {
  private readonly versions = new Map<string, number>();
  private readonly receipts = new Map<string, ReceiptRecord>();
  private readonly drafts = new Map<string, DraftRecord>();

  constructor(seed: readonly ObjectVersionSeed[] = []) {
    for (const item of seed) {
      this.versions.set(`${item.objectType}:${item.objectId}`, item.version);
    }
  }

  async getObjectVersion(objectType: string, objectId: string): Promise<number | undefined> {
    return this.versions.get(`${objectType}:${objectId}`);
  }

  async getReceipt(idempotencyKey: string): Promise<ReceiptRecord | undefined> {
    return this.receipts.get(idempotencyKey);
  }

  async putReceipt(record: ReceiptRecord): Promise<void> {
    this.receipts.set(record.idempotencyKey, record);
  }

  async insertDraft(draft: DraftRecord): Promise<void> {
    for (const existing of this.drafts.values()) {
      if (existing.idempotencyKey === draft.idempotencyKey) {
        throw new Error(`draft already exists for idempotencyKey '${draft.idempotencyKey}'`);
      }
    }
    this.drafts.set(draft.draftId, draft);
  }

  async listDrafts(): Promise<readonly DraftRecord[]> {
    return Array.from(this.drafts.values());
  }
}

export function createInMemoryRepo(seed: readonly ObjectVersionSeed[] = []): InMemoryCreateDraftRepo {
  return new InMemoryCreateDraftRepo(seed);
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  readonly repo: CreateDraftRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function withReplay(response: CreateDraftResponse): CreateDraftResponse {
  return { ...response, receipt: { ...response.receipt, replayed: true } };
}

export async function handleCreateDraft(
  input: unknown,
  deps: CreateDraftDeps,
): Promise<HandlerResult> {
  const validation = validateRequest(input);
  if (!validation.ok) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'request validation failed',
        details: { issues: validation.issues },
      },
    };
  }

  const request = validation.request;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const requestHash = hashRequest(request);

  // 1) 幂等：同键同体 → 回放；同键异体 → 冲突
  const existing = await deps.repo.getReceipt(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.requestHash !== requestHash) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: `idempotencyKey '${request.idempotencyKey}' was already used with a different request body`,
          details: { idempotencyKey: request.idempotencyKey },
        },
      };
    }
    return { ok: true, value: withReplay(existing.response) };
  }

  // 2) 乐观锁：跨对象读取快照的 expectedVersion 必须与服务端当前版本一致
  const references: ReadonlyArray<{ objectType: string; ref: ObjectRef }> = [
    { objectType: 'supplier', ref: request.payload.supplier },
    { objectType: 'specRevision', ref: request.payload.specRevision },
    { objectType: 'operationType', ref: request.payload.operationType },
    { objectType: 'priceUom', ref: request.payload.priceUom },
    { objectType: 'capacityUom', ref: request.payload.capacityUom },
  ];

  for (const { objectType, ref } of references) {
    const actualVersion = await deps.repo.getObjectVersion(objectType, ref.id);
    if (actualVersion === undefined) {
      return {
        ok: false,
        error: {
          code: 'OBJECT_NOT_FOUND',
          message: `${objectType} '${ref.id}' does not exist`,
          details: { objectType, objectId: ref.id },
        },
      };
    }
    if (actualVersion !== ref.expectedVersion) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `${objectType} '${ref.id}' version conflict: expected ${ref.expectedVersion}, actual ${actualVersion}`,
          details: {
            objectType,
            objectId: ref.id,
            expectedVersion: ref.expectedVersion,
            actualVersion,
          },
        },
      };
    }
  }

  // 3) 构建并落库草稿 + 回执
  const draftId = newId();
  const draftVersion = 1;
  const completedAt = now().toISOString();
  const draft: DraftRecord = {
    draftId,
    draftVersion,
    businessDate: request.businessDate,
    reason: request.reason,
    approvalRef: request.approvalRef,
    dependencySnapshotId: request.dependencySnapshotId,
    idempotencyKey: request.idempotencyKey,
    payload: request.payload,
    createdAt: new Date(completedAt),
  };

  const response: CreateDraftResponse = {
    status: 'completed',
    receipt: {
      receiptId: newId(),
      commandCode: COMMAND_CODE,
      idempotencyKey: request.idempotencyKey,
      resultKind: 'draft',
      completedAt,
      replayed: false,
      affectedObjects: [{ objectType: DRAFT_OBJECT_TYPE, objectId: draftId, version: draftVersion }],
    },
    result: { draftId, draftVersion, state: DRAFT_STATE },
  };

  try {
    await deps.repo.insertDraft(draft);
    await deps.repo.putReceipt({ idempotencyKey: request.idempotencyKey, requestHash, response });
  } catch (cause) {
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'failed to persist agreement draft',
        details: { cause: cause instanceof Error ? cause.message : String(cause) },
      },
    };
  }

  return { ok: true, value: response };
}
