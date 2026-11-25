import { createHash, randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* 常量 / 错误码                                                       */
/* ------------------------------------------------------------------ */

export const COMMAND_CODE = 'master.productSpec.createDraft' as const;
export const SCHEMA_VERSION = 'u21-core.1' as const;

export const ERROR_CODES = {
  INVALID_REQUEST: 'INVALID_REQUEST',
  UNSUPPORTED_SCHEMA_VERSION: 'UNSUPPORTED_SCHEMA_VERSION',
  IDEMPOTENCY_KEY_CONFLICT: 'IDEMPOTENCY_KEY_CONFLICT',
  REFERENCE_NOT_FOUND: 'REFERENCE_NOT_FOUND',
  STALE_VERSION: 'STALE_VERSION',
  POLICY_NOT_FOUND: 'POLICY_NOT_FOUND',
  EVIDENCE_NOT_FOUND: 'EVIDENCE_NOT_FOUND',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ApiError {
  code: ErrorCode;
  message: string;
  field?: string;
}

/* ------------------------------------------------------------------ */
/* 契约类型（严格对齐冻结 schema）                                      */
/* ------------------------------------------------------------------ */

export interface ObjectRef {
  id: string;
  expectedVersion: number;
}

export interface ProductSpecFields {
  itemId: ObjectRef;
  customerId: ObjectRef;
  code: string;
  customerItemCode?: string;
}

export interface CreateDraftPayload {
  target?: ObjectRef;
  fields: ProductSpecFields;
  sourceEvidenceRevisionIds: string[];
  policyRevisionId: string;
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

export interface CommandReceipt {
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
  changeKind: 'create' | 'amend';
}

export interface CreateDraftResponse {
  status: 'completed';
  receipt: CommandReceipt;
  result: CreateDraftResult;
}

/* ------------------------------------------------------------------ */
/* 数据访问层（内存实现，可替换为真实 repo）                             */
/* ------------------------------------------------------------------ */

export interface DraftRecord {
  draftId: string;
  draftVersion: number;
  changeKind: 'create' | 'amend';
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  policyRevisionId: string;
  fields: ProductSpecFields;
  createdAt: string;
}

export interface IdempotencyRecord {
  requestHash: string;
  response: CreateDraftResponse;
}

export interface DraftStore {
  drafts: Map<string, DraftRecord>;
  idempotency: Map<string, IdempotencyRecord>;
}

export function createDraftStore(): DraftStore {
  return { drafts: new Map<string, DraftRecord>(), idempotency: new Map<string, IdempotencyRecord>() };
}

/** 受权范围内的主数据快照：对象当前版本、可用政策修订、可用证据修订。 */
export interface MasterDataSnapshot {
  objectVersions: ReadonlyMap<string, number>;
  policyRevisionIds: ReadonlySet<string>;
  evidenceRevisionIds: ReadonlySet<string>;
}

export interface HandlerDeps {
  snapshot: MasterDataSnapshot;
  store: DraftStore;
  now: () => Date;
  newId: () => string;
}

/* ------------------------------------------------------------------ */
/* 默认快照种子（真实环境由 repo 查询获得）                              */
/* ------------------------------------------------------------------ */

export const DEFAULT_ITEM_ID = '11111111-1111-4111-8111-111111111111';
export const DEFAULT_ITEM_VERSION = 3;
export const DEFAULT_CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
export const DEFAULT_CUSTOMER_VERSION = 2;
export const DEFAULT_TARGET_ID = '55555555-5555-4555-8555-555555555555';
export const DEFAULT_TARGET_VERSION = 4;
export const DEFAULT_POLICY_REVISION_ID = '33333333-3333-4333-8333-333333333333';
export const DEFAULT_EVIDENCE_REVISION_ID = '44444444-4444-4444-8444-444444444444';

export function createDefaultSnapshot(): MasterDataSnapshot {
  return {
    objectVersions: new Map<string, number>([
      [DEFAULT_ITEM_ID, DEFAULT_ITEM_VERSION],
      [DEFAULT_CUSTOMER_ID, DEFAULT_CUSTOMER_VERSION],
      [DEFAULT_TARGET_ID, DEFAULT_TARGET_VERSION],
    ]),
    policyRevisionIds: new Set<string>([DEFAULT_POLICY_REVISION_ID]),
    evidenceRevisionIds: new Set<string>([DEFAULT_EVIDENCE_REVISION_ID]),
  };
}

export function createDefaultDeps(): HandlerDeps {
  return {
    snapshot: createDefaultSnapshot(),
    store: createDraftStore(),
    now: () => new Date(),
    newId: () => randomUUID(),
  };
}

/* ------------------------------------------------------------------ */
/* 结果类型                                                            */
/* ------------------------------------------------------------------ */

export interface HandlerSuccess {
  ok: true;
  statusCode: 200 | 201;
  body: CreateDraftResponse;
}

export interface HandlerFailure {
  ok: false;
  statusCode: 400 | 404 | 409;
  error: ApiError;
}

export type HandlerResult = HandlerSuccess | HandlerFailure;

/* ------------------------------------------------------------------ */
/* 校验工具                                                            */
/* ------------------------------------------------------------------ */

type Validated<T> = { ok: true; value: T } | { ok: false; error: ApiError };

interface InvalidResult {
  ok: false;
  error: ApiError;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'businessDate',
  'reason',
  'approvalRef',
  'dependencySnapshotId',
  'payload',
]);
const PAYLOAD_KEYS: ReadonlySet<string> = new Set(['target', 'fields', 'sourceEvidenceRevisionIds', 'policyRevisionId']);
const FIELDS_KEYS: ReadonlySet<string> = new Set(['itemId', 'customerId', 'code', 'customerItemCode']);
const REF_KEYS: ReadonlySet<string> = new Set(['id', 'expectedVersion']);

function invalid(code: ErrorCode, message: string, field?: string): InvalidResult {
  return field === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, field } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateString(raw: unknown, field: string, minLength: number, maxLength: number): Validated<string> {
  if (typeof raw !== 'string') {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field} must be a string`, field);
  }
  const length = [...raw].length;
  if (length < minLength || length > maxLength) {
    return invalid(
      ERROR_CODES.INVALID_REQUEST,
      `${field} must contain between ${minLength} and ${maxLength} characters (got ${length})`,
      field,
    );
  }
  return { ok: true, value: raw };
}

function validateUuid(raw: unknown, field: string): Validated<string> {
  if (typeof raw !== 'string') {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field} must be a UUID string`, field);
  }
  if (!UUID_RE.test(raw)) {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field} must be a canonical UUID`, field);
  }
  return { ok: true, value: raw };
}

function validateDate(raw: unknown, field: string): Validated<string> {
  const asString = validateString(raw, field, 10, 10);
  if (!asString.ok) {
    return asString;
  }
  const match = DATE_RE.exec(asString.value);
  if (match === null) {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field} must be an ISO date (YYYY-MM-DD)`, field);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field} is not a real calendar date`, field);
  }
  return { ok: true, value: asString.value };
}

function validateObjectRef(raw: unknown, field: string): Validated<ObjectRef> {
  if (!isPlainObject(raw)) {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field} must be an object`, field);
  }
  for (const key of Object.keys(raw)) {
    if (!REF_KEYS.has(key)) {
      return invalid(ERROR_CODES.INVALID_REQUEST, `unexpected property ${field}.${key}`, `${field}.${key}`);
    }
  }
  const id = validateUuid(raw.id, `${field}.id`);
  if (!id.ok) {
    return id;
  }
  const version = raw.expectedVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field}.expectedVersion must be an integer >= 1`, `${field}.expectedVersion`);
  }
  return { ok: true, value: { id: id.value, expectedVersion: version } };
}

function validateFields(raw: unknown): Validated<ProductSpecFields> {
  if (!isPlainObject(raw)) {
    return invalid(ERROR_CODES.INVALID_REQUEST, 'payload.fields must be an object', 'payload.fields');
  }
  for (const key of Object.keys(raw)) {
    if (!FIELDS_KEYS.has(key)) {
      return invalid(ERROR_CODES.INVALID_REQUEST, `unexpected property payload.fields.${key}`, `payload.fields.${key}`);
    }
  }
  const itemId = validateObjectRef(raw.itemId, 'payload.fields.itemId');
  if (!itemId.ok) {
    return itemId;
  }
  const customerId = validateObjectRef(raw.customerId, 'payload.fields.customerId');
  if (!customerId.ok) {
    return customerId;
  }
  const code = validateString(raw.code, 'payload.fields.code', 1, 64);
  if (!code.ok) {
    return code;
  }
  const value: ProductSpecFields = { itemId: itemId.value, customerId: customerId.value, code: code.value };
  if (raw.customerItemCode !== undefined) {
    const customerItemCode = validateString(raw.customerItemCode, 'payload.fields.customerItemCode', 1, 200);
    if (!customerItemCode.ok) {
      return customerItemCode;
    }
    value.customerItemCode = customerItemCode.value;
  }
  return { ok: true, value };
}

function validateEvidenceIds(raw: unknown): Validated<string[]> {
  const field = 'payload.sourceEvidenceRevisionIds';
  if (!Array.isArray(raw)) {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field} must be an array`, field);
  }
  if (raw.length < 1 || raw.length > 500) {
    return invalid(ERROR_CODES.INVALID_REQUEST, `${field} must contain between 1 and 500 items`, field);
  }
  const ids: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const parsed = validateUuid(raw[index], `${field}[${index}]`);
    if (!parsed.ok) {
      return parsed;
    }
    ids.push(parsed.value);
  }
  return { ok: true, value: ids };
}

function validatePayload(raw: unknown): Validated<CreateDraftPayload> {
  if (!isPlainObject(raw)) {
    return invalid(ERROR_CODES.INVALID_REQUEST, 'payload must be an object', 'payload');
  }
  for (const key of Object.keys(raw)) {
    if (!PAYLOAD_KEYS.has(key)) {
      return invalid(ERROR_CODES.INVALID_REQUEST, `unexpected property payload.${key}`, `payload.${key}`);
    }
  }
  const fields = validateFields(raw.fields);
  if (!fields.ok) {
    return fields;
  }
  const evidenceIds = validateEvidenceIds(raw.sourceEvidenceRevisionIds);
  if (!evidenceIds.ok) {
    return evidenceIds;
  }
  const policyRevisionId = validateUuid(raw.policyRevisionId, 'payload.policyRevisionId');
  if (!policyRevisionId.ok) {
    return policyRevisionId;
  }
  const value: CreateDraftPayload = {
    fields: fields.value,
    sourceEvidenceRevisionIds: evidenceIds.value,
    policyRevisionId: policyRevisionId.value,
  };
  if (raw.target !== undefined) {
    const target = validateObjectRef(raw.target, 'payload.target');
    if (!target.ok) {
      return target;
    }
    value.target = target.value;
  }
  return { ok: true, value };
}

function validateRequest(raw: unknown): Validated<CreateDraftRequest> {
  if (!isPlainObject(raw)) {
    return invalid(ERROR_CODES.INVALID_REQUEST, 'request body must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      return invalid(ERROR_CODES.INVALID_REQUEST, `unexpected top-level property ${key}`, key);
    }
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    return invalid(
      ERROR_CODES.UNSUPPORTED_SCHEMA_VERSION,
      `schemaVersion must be "${SCHEMA_VERSION}"`,
      'schemaVersion',
    );
  }
  const idempotencyKey = validateString(raw.idempotencyKey, 'idempotencyKey', 1, 128);
  if (!idempotencyKey.ok) {
    return idempotencyKey;
  }
  const businessDate = validateDate(raw.businessDate, 'businessDate');
  if (!businessDate.ok) {
    return businessDate;
  }
  const reason = validateString(raw.reason, 'reason', 1, 2000);
  if (!reason.ok) {
    return reason;
  }
  let approvalRef: string | undefined;
  if (raw.approvalRef !== undefined) {
    const parsed = validateUuid(raw.approvalRef, 'approvalRef');
    if (!parsed.ok) {
      return parsed;
    }
    approvalRef = parsed.value;
  }
  let dependencySnapshotId: string | undefined;
  if (raw.dependencySnapshotId !== undefined) {
    const parsed = validateUuid(raw.dependencySnapshotId, 'dependencySnapshotId');
    if (!parsed.ok) {
      return parsed;
    }
    dependencySnapshotId = parsed.value;
  }
  const payload = validatePayload(raw.payload);
  if (!payload.ok) {
    return payload;
  }
  const value: CreateDraftRequest = {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: idempotencyKey.value,
    businessDate: businessDate.value,
    reason: reason.value,
    payload: payload.value,
  };
  if (approvalRef !== undefined) {
    value.approvalRef = approvalRef;
  }
  if (dependencySnapshotId !== undefined) {
    value.dependencySnapshotId = dependencySnapshotId;
  }
  return { ok: true, value };
}

/* ------------------------------------------------------------------ */
/* 引用核验（服务端不信客户端 tenant/version）                           */
/* ------------------------------------------------------------------ */

interface ReferenceFailure {
  statusCode: 404 | 409;
  error: ApiError;
}

function checkObjectRef(ref: ObjectRef, field: string, role: string, snapshot: MasterDataSnapshot): ReferenceFailure | null {
  const current = snapshot.objectVersions.get(ref.id);
  if (current === undefined) {
    return {
      statusCode: 404,
      error: {
        code: ERROR_CODES.REFERENCE_NOT_FOUND,
        message: `${role} ${ref.id} does not exist or is not accessible`,
        field,
      },
    };
  }
  if (current !== ref.expectedVersion) {
    return {
      statusCode: 409,
      error: {
        code: ERROR_CODES.STALE_VERSION,
        message: `${role} ${ref.id} expected version ${ref.expectedVersion} but current version is ${current}`,
        field,
      },
    };
  }
  return null;
}

function validateReferences(request: CreateDraftRequest, snapshot: MasterDataSnapshot): ReferenceFailure | null {
  const itemFailure = checkObjectRef(
    request.payload.fields.itemId,
    'payload.fields.itemId',
    'productItem',
    snapshot,
  );
  if (itemFailure !== null) {
    return itemFailure;
  }
  const customerFailure = checkObjectRef(
    request.payload.fields.customerId,
    'payload.fields.customerId',
    'customer',
    snapshot,
  );
  if (customerFailure !== null) {
    return customerFailure;
  }
  if (request.payload.target !== undefined) {
    const targetFailure = checkObjectRef(request.payload.target, 'payload.target', 'productSpec', snapshot);
    if (targetFailure !== null) {
      return targetFailure;
    }
  }
  if (!snapshot.policyRevisionIds.has(request.payload.policyRevisionId)) {
    return {
      statusCode: 404,
      error: {
        code: ERROR_CODES.POLICY_NOT_FOUND,
        message: `policyRevision ${request.payload.policyRevisionId} is not an active master data policy`,
        field: 'payload.policyRevisionId',
      },
    };
  }
  for (let index = 0; index < request.payload.sourceEvidenceRevisionIds.length; index += 1) {
    const evidenceId = request.payload.sourceEvidenceRevisionIds[index];
    if (evidenceId === undefined || !snapshot.evidenceRevisionIds.has(evidenceId)) {
      return {
        statusCode: 404,
        error: {
          code: ERROR_CODES.EVIDENCE_NOT_FOUND,
          message: `evidence revision ${String(evidenceId)} is not uploaded or not accessible`,
          field: `payload.sourceEvidenceRevisionIds[${index}]`,
        },
      };
    }
  }
  return null;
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
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([entryKey, entryValue]) => `${JSON.stringify(entryKey)}:${stableStringify(entryValue)}`).join(',')}}`;
}

function hashRequest(request: CreateDraftRequest): string {
  return createHash('sha256').update(stableStringify(request), 'utf8').digest('hex');
}

/* ------------------------------------------------------------------ */
/* handler：校验 -> 幂等 -> 业务 -> 落库 -> 回执                        */
/* ------------------------------------------------------------------ */

export function createProductSpecCreateDraftHandler(overrides: Partial<HandlerDeps> = {}) {
  const deps: HandlerDeps = { ...createDefaultDeps(), ...overrides };

  return function handleProductSpecCreateDraft(rawInput: unknown): HandlerResult {
    const validated = validateRequest(rawInput);
    if (!validated.ok) {
      return { ok: false, statusCode: 400, error: validated.error };
    }
    const request = validated.value;
    const requestHash = hashRequest(request);

    const existing = deps.store.idempotency.get(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestHash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: {
            code: ERROR_CODES.IDEMPOTENCY_KEY_CONFLICT,
            message: `idempotencyKey "${request.idempotencyKey}" was already used with a different request body`,
            field: 'idempotencyKey',
          },
        };
      }
      return {
        ok: true,
        statusCode: 200,
        body: {
          status: 'completed',
          receipt: { ...existing.response.receipt, replayed: true },
          result: { ...existing.response.result },
        },
      };
    }

    const referenceFailure = validateReferences(request, deps.snapshot);
    if (referenceFailure !== null) {
      return { ok: false, statusCode: referenceFailure.statusCode, error: referenceFailure.error };
    }

    const draftId = deps.newId();
    const draftVersion = 1;
    const changeKind: 'create' | 'amend' = request.payload.target === undefined ? 'create' : 'amend';
    const completedAt = deps.now().toISOString();

    const body: CreateDraftResponse = {
      status: 'completed',
      receipt: {
        receiptId: deps.newId(),
        commandCode: COMMAND_CODE,
        idempotencyKey: request.idempotencyKey,
        resultKind: 'draft',
        completedAt,
        replayed: false,
        affectedObjects: [{ objectType: 'master.productSpec.draft', objectId: draftId, version: draftVersion }],
      },
      result: { draftId, draftVersion, changeKind },
    };

    deps.store.drafts.set(draftId, {
      draftId,
      draftVersion,
      changeKind,
      idempotencyKey: request.idempotencyKey,
      businessDate: request.businessDate,
      reason: request.reason,
      policyRevisionId: request.payload.policyRevisionId,
      fields: request.payload.fields,
      createdAt: completedAt,
    });
    deps.store.idempotency.set(request.idempotencyKey, { requestHash, response: body });

    return { ok: true, statusCode: 201, body };
  };
}

export const handleProductSpecCreateDraft = createProductSpecCreateDraftHandler();
