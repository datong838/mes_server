import { createHash, randomUUID } from 'node:crypto';

export const COMMAND_CODE = 'dictionary.operationType.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;
export const DRAFT_OBJECT_TYPE = 'dictionary.operationType' as const;
export const INITIAL_DRAFT_VERSION = 1;

/* ------------------------------------------------------------------ */
/* 契约类型（与 cloud/contracts/schemas 中已冻结的 schema 一一对应）    */
/* ------------------------------------------------------------------ */

export interface InventoryOperationTypeRef {
  id: string;
  expectedVersion: number;
}

export interface OperationTypeDraftPayload {
  code: string;
  name: string;
  categoryCode: string;
  inventoryOperationType?: InventoryOperationTypeRef;
  capabilityPolicyRevisionId: string;
  sourcePolicyRevisionId: string;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  approvalRef?: string;
  dependencySnapshotId?: string;
  payload: OperationTypeDraftPayload;
}

export interface AffectedObject {
  objectType: string;
  objectId: string;
  version: number;
}

export interface Receipt {
  receiptId: string;
  commandCode: typeof COMMAND_CODE;
  idempotencyKey: string;
  resultKind: 'draft';
  completedAt: string;
  replayed: boolean;
  affectedObjects: AffectedObject[];
}

export interface CreateDraftResult {
  draftId: string;
  draftVersion: number;
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: Receipt;
  result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* 错误码                                                              */
/* ------------------------------------------------------------------ */

export type CreateDraftErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_KEY_CONFLICT';

export class CreateDraftError extends Error {
  public readonly code: CreateDraftErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: CreateDraftErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'CreateDraftError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function fail(
  code: CreateDraftErrorCode,
  message: string,
  field?: string,
): never {
  throw new CreateDraftError(code, message, field === undefined ? undefined : { field });
}

/* ------------------------------------------------------------------ */
/* 入参校验（handler 层职责）                                           */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const REQUEST_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);

const PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'code',
  'name',
  'categoryCode',
  'inventoryOperationType',
  'capabilityPolicyRevisionId',
  'sourcePolicyRevisionId',
]);

const INVENTORY_REF_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

function asPlainObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('INVALID_ARGUMENT', `${field} must be a JSON object`, field);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  field: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const path = field === '' ? key : `${field}.${key}`;
      fail('INVALID_ARGUMENT', `unexpected property: ${path}`, path);
    }
  }
}

function requireString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    fail('INVALID_ARGUMENT', `${field} must be a string`, field);
  }
  if (value.length < min || value.length > max) {
    fail(
      'INVALID_ARGUMENT',
      `${field} length must be between ${min} and ${max} characters`,
      field,
    );
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    fail('INVALID_ARGUMENT', `${field} must be a uuid string`, field);
  }
  if (!UUID_RE.test(value)) {
    fail('INVALID_ARGUMENT', `${field} must be a uuid`, field);
  }
  return value;
}

function requireIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    fail('INVALID_ARGUMENT', `${field} must be a date in YYYY-MM-DD format`, field);
  }
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    fail('INVALID_ARGUMENT', `${field} is not a real calendar date`, field);
  }
  return value;
}

function validateInventoryOperationType(value: unknown): InventoryOperationTypeRef {
  const field = 'payload.inventoryOperationType';
  if (value === undefined) {
    fail('INVALID_ARGUMENT', `${field} must be an object when provided`, field);
  }
  const obj = asPlainObject(value, field);
  rejectUnknownKeys(obj, INVENTORY_REF_KEYS, field);
  const id = requireUuid(obj.id, `${field}.id`);
  const expectedVersion = obj.expectedVersion;
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion)) {
    fail('INVALID_ARGUMENT', `${field}.expectedVersion must be an integer`, `${field}.expectedVersion`);
  }
  if (expectedVersion < 1) {
    fail('INVALID_ARGUMENT', `${field}.expectedVersion must be >= 1`, `${field}.expectedVersion`);
  }
  return { id, expectedVersion };
}

function validatePayload(value: unknown): OperationTypeDraftPayload {
  const obj = asPlainObject(value, 'payload');
  rejectUnknownKeys(obj, PAYLOAD_KEYS, 'payload');

  const payload: OperationTypeDraftPayload = {
    code: requireString(obj.code, 'payload.code', 1, 2000),
    name: requireString(obj.name, 'payload.name', 1, 2000),
    categoryCode: requireString(obj.categoryCode, 'payload.categoryCode', 1, 2000),
    capabilityPolicyRevisionId: requireUuid(
      obj.capabilityPolicyRevisionId,
      'payload.capabilityPolicyRevisionId',
    ),
    sourcePolicyRevisionId: requireUuid(
      obj.sourcePolicyRevisionId,
      'payload.sourcePolicyRevisionId',
    ),
  };

  if (obj.inventoryOperationType !== undefined) {
    payload.inventoryOperationType = validateInventoryOperationType(obj.inventoryOperationType);
  }

  return payload;
}

/**
 * 校验并归一化 createDraft 请求体；任何不合规输入都以 CreateDraftError 抛出。
 */
export function validateCreateDraftRequest(input: unknown): CreateDraftRequest {
  const body = asPlainObject(input, 'request');
  rejectUnknownKeys(body, REQUEST_KEYS, '');

  if (body.schemaVersion !== SCHEMA_VERSION) {
    fail(
      'UNSUPPORTED_SCHEMA_VERSION',
      `schemaVersion must be "${SCHEMA_VERSION}"`,
      'schemaVersion',
    );
  }

  const request: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: requireString(body.idempotencyKey, 'idempotencyKey', 1, 128),
    businessDate: requireIsoDate(body.businessDate, 'businessDate'),
    reason: requireString(body.reason, 'reason', 1, 2000),
    payload: validatePayload(body.payload),
  };

  if (body.approvalRef !== undefined) {
    request.approvalRef = requireUuid(body.approvalRef, 'approvalRef');
  }
  if (body.dependencySnapshotId !== undefined) {
    request.dependencySnapshotId = requireUuid(body.dependencySnapshotId, 'dependencySnapshotId');
  }

  return request;
}

/* ------------------------------------------------------------------ */
/* 请求指纹（幂等比对用）                                               */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const body = keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',');
  return `{${body}}`;
}

export function hashCreateDraftRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request), 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ */
/* repo 层（数据访问抽象 + 内存实现，可替换为真实 DB）                   */
/* ------------------------------------------------------------------ */

export interface IdempotencyRecord {
  requestHash: string;
  receipt: Receipt;
  result: CreateDraftResult;
}

export interface CreateDraftRepo {
  findByIdempotencyKey(idempotencyKey: string): IdempotencyRecord | undefined;
  save(idempotencyKey: string, record: IdempotencyRecord): void;
}

export class InMemoryCreateDraftRepo implements CreateDraftRepo {
  private readonly store = new Map<string, IdempotencyRecord>();

  public findByIdempotencyKey(idempotencyKey: string): IdempotencyRecord | undefined {
    return this.store.get(idempotencyKey);
  }

  public save(idempotencyKey: string, record: IdempotencyRecord): void {
    this.store.set(idempotencyKey, record);
  }
}

const defaultRepo: CreateDraftRepo = new InMemoryCreateDraftRepo();

/* ------------------------------------------------------------------ */
/* service + handler 编排                                              */
/* ------------------------------------------------------------------ */

export interface CreateDraftDeps {
  repo?: CreateDraftRepo;
  clock?: () => Date;
  idFactory?: () => string;
}

function cloneReceipt(receipt: Receipt, replayed: boolean): Receipt {
  return {
    receiptId: receipt.receiptId,
    commandCode: receipt.commandCode,
    idempotencyKey: receipt.idempotencyKey,
    resultKind: receipt.resultKind,
    completedAt: receipt.completedAt,
    replayed,
    affectedObjects: receipt.affectedObjects.map((item) => ({ ...item })),
  };
}

/**
 * dictionary.operationType.createDraft 主入口：校验 → 幂等复放 → 生成草稿 → 落库 → 回执。
 */
export function createDraftOperationType(
  rawInput: unknown,
  deps: CreateDraftDeps = {},
): CreateDraftResponse {
  const request = validateCreateDraftRequest(rawInput);

  const repo = deps.repo ?? defaultRepo;
  const clock = deps.clock ?? (() => new Date());
  const idFactory = deps.idFactory ?? (() => randomUUID());

  const requestHash = hashCreateDraftRequest(request);
  const existing = repo.findByIdempotencyKey(request.idempotencyKey);

  if (existing !== undefined) {
    if (existing.requestHash !== requestHash) {
      throw new CreateDraftError(
        'IDEMPOTENCY_KEY_CONFLICT',
        'idempotencyKey was already used with a different request payload',
        { field: 'idempotencyKey', idempotencyKey: request.idempotencyKey },
      );
    }
    return {
      status: 'completed',
      receipt: cloneReceipt(existing.receipt, true),
      result: { ...existing.result },
    };
  }

  const draftId = idFactory();
  const receiptId = idFactory();
  const completedAt = clock().toISOString();

  const result: CreateDraftResult = {
    draftId,
    draftVersion: INITIAL_DRAFT_VERSION,
  };

  const receipt: Receipt = {
    receiptId,
    commandCode: COMMAND_CODE,
    idempotencyKey: request.idempotencyKey,
    resultKind: 'draft',
    completedAt,
    replayed: false,
    affectedObjects: [
      {
        objectType: DRAFT_OBJECT_TYPE,
        objectId: draftId,
        version: INITIAL_DRAFT_VERSION,
      },
    ],
  };

  repo.save(request.idempotencyKey, { requestHash, receipt, result });

  return {
    status: 'completed',
    receipt: cloneReceipt(receipt, false),
    result: { ...result },
  };
}

/* ------------------------------------------------------------------ */
/* 传输层适配：把异常映射为带错误码的结构化结果                          */
/* ------------------------------------------------------------------ */

export type CreateDraftHandlerResult =
  | { ok: true; value: CreateDraftResponse }
  | {
      ok: false;
      error: {
        code: CreateDraftErrorCode;
        message: string;
        details?: Readonly<Record<string, unknown>>;
      };
    };

export function handleCreateDraftCommand(
  rawInput: unknown,
  deps: CreateDraftDeps = {},
): CreateDraftHandlerResult {
  try {
    return { ok: true, value: createDraftOperationType(rawInput, deps) };
  } catch (error) {
    if (error instanceof CreateDraftError) {
      return {
        ok: false,
        error:
          error.details === undefined
            ? { code: error.code, message: error.message }
            : { code: error.code, message: error.message, details: error.details },
      };
    }
    throw error;
  }
}
