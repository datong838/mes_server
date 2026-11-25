/**
 * materialConversion.closeOrder
 *
 * 关闭物料转换单：一次性固化转换结果、委外收货、完整对账归档，并生成关单回执快照。
 *
 * 分层说明（同文件内合并实现，但职责边界清晰）：
 *  - handler : handleCloseOrder        —— 入参校验、错误码映射、流程编排
 *  - service : buildResponse           —— 业务规则（幂等、快照标识派生、关单状态）
 *  - repo    : InMemoryCloseOrderStore —— 幂等记录 / 关单状态的持久化抽象
 */
import { createHash } from 'node:crypto';

export const CLOSE_ORDER_API_ID = 'materialConversion.closeOrder' as const;
export const CLOSE_ORDER_SCHEMA_VERSION = 'u21-material-conversion.design.1' as const;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ROOT_VERSION_RE = /^[1-9][0-9]{0,18}$/;

const MAX_ID_LISTS_ITEMS = 500;
const MAX_REASON_LENGTH = 2000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

const ALLOWED_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'idempotencyKey',
  'approvalBindingId',
  'policyRevisionId',
  'sourceContext',
  'reason',
  'conversionOrder',
  'subcontractOrder',
  'completeReconciliation',
]);

export type JsonObject = Record<string, unknown>;

/** 冻结契约 materialConversion.closeOrder.request 的运行时形态 */
export interface CloseOrderRequestBody {
  schemaVersion: typeof CLOSE_ORDER_SCHEMA_VERSION;
  idempotencyKey: string;
  approvalBindingId: string;
  policyRevisionId: string;
  sourceContext: JsonObject;
  reason: string;
  conversionOrder: JsonObject;
  subcontractOrder: JsonObject;
  completeReconciliation: JsonObject;
}

/** 冻结契约 materialConversion.closeOrder.response.result */
export interface CloseOrderResult {
  conversionOrderId: string;
  subcontractOrderId: string;
  rootVersion: string;
  state: 'open' | 'closed';
  resolutionId: string;
  batchId: string | null;
  inputIds: string[];
  outputIds: string[];
  attributionIds: string[];
  lossIds: string[];
  subcontractReceiptIds: string[];
  sourceAllocationIds: string[];
  inventoryTxnIds: string[];
  reconciliationArchive: JsonObject;
  qualificationGranted: false;
  financialPaymentRequested: false;
  externalActuationRequested: false;
}

/** 冻结契约 materialConversion.closeOrder.response */
export interface CloseOrderResponse {
  schemaVersion: typeof CLOSE_ORDER_SCHEMA_VERSION;
  receiptId: string;
  snapshotId: string;
  completedAt: string;
  replayed: false;
  result: CloseOrderResult;
}

export type CloseOrderErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'IDEMPOTENCY_CONFLICT'
  | 'ALREADY_CLOSED'
  | 'INTERNAL';

export interface CloseOrderErrorBody {
  code: CloseOrderErrorCode;
  message: string;
  field?: string;
}

export interface CloseOrderSuccessOutcome {
  ok: true;
  httpStatus: 200;
  body: CloseOrderResponse;
}

export interface CloseOrderFailureOutcome {
  ok: false;
  httpStatus: number;
  error: CloseOrderErrorBody;
}

export type CloseOrderOutcome = CloseOrderSuccessOutcome | CloseOrderFailureOutcome;

export interface ValidationSuccess<T> {
  ok: true;
  value: T;
}

export interface ValidationFailure {
  ok: false;
  code: CloseOrderErrorCode;
  message: string;
  field?: string;
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

/** repo 层：一条已完成的关单记录 */
export interface CloseOrderStoreRecord {
  fingerprint: string;
  conversionOrderId: string;
  response: CloseOrderResponse;
}

export interface CloseOrderStore {
  findByIdempotencyKey(idempotencyKey: string): CloseOrderStoreRecord | undefined;
  findByConversionOrderId(conversionOrderId: string): CloseOrderStoreRecord | undefined;
  save(idempotencyKey: string, record: CloseOrderStoreRecord): void;
}

export class InMemoryCloseOrderStore implements CloseOrderStore {
  private readonly byIdempotencyKey = new Map<string, CloseOrderStoreRecord>();
  private readonly byConversionOrderId = new Map<string, CloseOrderStoreRecord>();

  findByIdempotencyKey(idempotencyKey: string): CloseOrderStoreRecord | undefined {
    return this.byIdempotencyKey.get(idempotencyKey);
  }

  findByConversionOrderId(conversionOrderId: string): CloseOrderStoreRecord | undefined {
    return this.byConversionOrderId.get(conversionOrderId);
  }

  save(idempotencyKey: string, record: CloseOrderStoreRecord): void {
    this.byIdempotencyKey.set(idempotencyKey, record);
    this.byConversionOrderId.set(record.conversionOrderId, record);
  }

  clear(): void {
    this.byIdempotencyKey.clear();
    this.byConversionOrderId.clear();
  }

  get size(): number {
    return this.byIdempotencyKey.size;
  }
}

export const defaultCloseOrderStore = new InMemoryCloseOrderStore();

export interface CloseOrderDeps {
  /** 可注入时钟，便于测试断言 completedAt */
  clock?: () => Date;
  /** 可注入仓储，默认使用进程内单例 */
  store?: CloseOrderStore;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: CloseOrderErrorCode, message: string, field?: string): ValidationFailure {
  const failure: ValidationFailure = { ok: false, code, message };
  if (field !== undefined) {
    failure.field = field;
  }
  return failure;
}

function requireUuid(source: JsonObject, field: string): ValidationResult<string> {
  const value = source[field];
  if (value === undefined) {
    return fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    return fail('INVALID_ARGUMENT', `${field} must be a uuid`, field);
  }
  return { ok: true, value };
}

function requireDocumentRef(source: JsonObject, field: string): ValidationResult<JsonObject> {
  const value = source[field];
  if (value === undefined) {
    return fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (!isPlainObject(value)) {
    return fail('INVALID_ARGUMENT', `${field} must be an object`, field);
  }
  if (Object.keys(value).length === 0) {
    return fail('INVALID_ARGUMENT', `${field} must not be empty`, field);
  }
  const id = value.id;
  if (id !== undefined && (typeof id !== 'string' || !UUID_RE.test(id))) {
    return fail('INVALID_ARGUMENT', `${field}.id must be a uuid`, `${field}.id`);
  }
  return { ok: true, value };
}

function requireObserved(source: JsonObject, field: string): ValidationResult<JsonObject> {
  const value = source[field];
  if (value === undefined) {
    return fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (!isPlainObject(value)) {
    return fail('INVALID_ARGUMENT', `${field} must be an object`, field);
  }
  if (Object.keys(value).length === 0) {
    return fail('INVALID_ARGUMENT', `${field} must not be empty`, field);
  }
  const id = value.id;
  if (id !== undefined && (typeof id !== 'string' || !UUID_RE.test(id))) {
    return fail('INVALID_ARGUMENT', `${field}.id must be a uuid`, `${field}.id`);
  }
  return { ok: true, value };
}

/**
 * handler 层入参校验：严格对齐冻结 schema（additionalProperties=false + required + 长度/格式约束）。
 */
export function validateCloseOrderRequest(raw: unknown): ValidationResult<CloseOrderRequestBody> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be a JSON object');
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      return fail('INVALID_ARGUMENT', `unknown property "${key}" is not allowed`, key);
    }
  }

  const schemaVersion = raw.schemaVersion;
  if (schemaVersion === undefined) {
    return fail('MISSING_FIELD', 'schemaVersion is required', 'schemaVersion');
  }
  if (schemaVersion !== CLOSE_ORDER_SCHEMA_VERSION) {
    return fail(
      'INVALID_ARGUMENT',
      `schemaVersion must be "${CLOSE_ORDER_SCHEMA_VERSION}"`,
      'schemaVersion',
    );
  }

  const idempotencyKey = raw.idempotencyKey;
  if (idempotencyKey === undefined) {
    return fail('MISSING_FIELD', 'idempotencyKey is required', 'idempotencyKey');
  }
  if (typeof idempotencyKey !== 'string') {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a string', 'idempotencyKey');
  }
  if (idempotencyKey.trim().length === 0) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must not be blank', 'idempotencyKey');
  }
  if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return fail(
      'INVALID_ARGUMENT',
      `idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      'idempotencyKey',
    );
  }

  const approvalBindingId = requireUuid(raw, 'approvalBindingId');
  if (!approvalBindingId.ok) {
    return approvalBindingId;
  }

  const policyRevisionId = requireUuid(raw, 'policyRevisionId');
  if (!policyRevisionId.ok) {
    return policyRevisionId;
  }

  const sourceContext = requireDocumentRef(raw, 'sourceContext');
  if (!sourceContext.ok) {
    return sourceContext;
  }

  const reason = raw.reason;
  if (reason === undefined) {
    return fail('MISSING_FIELD', 'reason is required', 'reason');
  }
  if (typeof reason !== 'string') {
    return fail('INVALID_ARGUMENT', 'reason must be a string', 'reason');
  }
  if (reason.trim().length === 0) {
    return fail('INVALID_ARGUMENT', 'reason must not be blank', 'reason');
  }
  if (reason.length > MAX_REASON_LENGTH) {
    return fail(
      'INVALID_ARGUMENT',
      `reason must be at most ${MAX_REASON_LENGTH} characters`,
      'reason',
    );
  }

  const conversionOrder = requireObserved(raw, 'conversionOrder');
  if (!conversionOrder.ok) {
    return conversionOrder;
  }

  const subcontractOrder = requireObserved(raw, 'subcontractOrder');
  if (!subcontractOrder.ok) {
    return subcontractOrder;
  }

  const completeReconciliation = requireDocumentRef(raw, 'completeReconciliation');
  if (!completeReconciliation.ok) {
    return completeReconciliation;
  }

  return {
    ok: true,
    value: {
      schemaVersion: CLOSE_ORDER_SCHEMA_VERSION,
      idempotencyKey,
      approvalBindingId: approvalBindingId.value,
      policyRevisionId: policyRevisionId.value,
      sourceContext: sourceContext.value,
      reason,
      conversionOrder: conversionOrder.value,
      subcontractOrder: subcontractOrder.value,
      completeReconciliation: completeReconciliation.value,
    },
  };
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as JsonObject;
  const keys = Object.keys(record).sort();
  const encodedEntries = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${encodedEntries.join(',')}}`;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function fingerprintOf(body: CloseOrderRequestBody): string {
  return sha256Hex(canonicalize(body));
}

/** 由种子派生确定性 UUID（version 5 / variant 8），保证同一幂等键产生稳定标识 */
function derivedUuid(seed: string): string {
  const hex = sha256Hex(seed).slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = '8';
  const joined = hex.join('');
  return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20, 32)}`;
}

function resolveObservedId(observed: JsonObject): string {
  const id = observed.id;
  if (typeof id === 'string' && UUID_RE.test(id)) {
    return id;
  }
  return derivedUuid(`observed:${canonicalize(observed)}`);
}

function resolveRootVersion(observed: JsonObject): string {
  const rootVersion = observed.rootVersion;
  if (typeof rootVersion === 'string' && ROOT_VERSION_RE.test(rootVersion)) {
    return rootVersion;
  }
  if (typeof rootVersion === 'number' && Number.isSafeInteger(rootVersion) && rootVersion >= 1) {
    return String(rootVersion);
  }
  const version = observed.version;
  if (typeof version === 'string' && ROOT_VERSION_RE.test(version)) {
    return version;
  }
  return '1';
}

function resolveBatchId(observed: JsonObject): string | null {
  const batchId = observed.batchId;
  if (typeof batchId === 'string' && UUID_RE.test(batchId)) {
    return batchId;
  }
  return null;
}

function uuidList(observed: JsonObject, field: string): string[] {
  const value = observed[field];
  if (!Array.isArray(value)) {
    return [];
  }
  const collected: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && UUID_RE.test(item)) {
      collected.push(item);
    }
    if (collected.length >= MAX_ID_LISTS_ITEMS) {
      break;
    }
  }
  return collected;
}

function httpStatusForCode(code: CloseOrderErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
    case 'MISSING_FIELD':
      return 400;
    case 'IDEMPOTENCY_CONFLICT':
    case 'ALREADY_CLOSED':
      return 409;
    case 'INTERNAL':
      return 500;
    default:
      return 500;
  }
}

function failureOutcome(
  code: CloseOrderErrorCode,
  message: string,
  field?: string,
): CloseOrderFailureOutcome {
  const error: CloseOrderErrorBody = { code, message };
  if (field !== undefined) {
    error.field = field;
  }
  return { ok: false, httpStatus: httpStatusForCode(code), error };
}

/** service 层：根据校验后的请求构造关单回执 */
function buildResponse(
  body: CloseOrderRequestBody,
  ids: { conversionOrderId: string; subcontractOrderId: string },
  completedAt: Date,
): CloseOrderResponse {
  const seed = `${body.idempotencyKey}:${ids.conversionOrderId}:${ids.subcontractOrderId}`;
  const conversionOrder = body.conversionOrder;
  return {
    schemaVersion: CLOSE_ORDER_SCHEMA_VERSION,
    receiptId: derivedUuid(`receipt:${seed}`),
    snapshotId: derivedUuid(`snapshot:${seed}`),
    completedAt: completedAt.toISOString(),
    replayed: false,
    result: {
      conversionOrderId: ids.conversionOrderId,
      subcontractOrderId: ids.subcontractOrderId,
      rootVersion: resolveRootVersion(conversionOrder),
      state: 'closed',
      resolutionId: derivedUuid(`resolution:${seed}`),
      batchId: resolveBatchId(conversionOrder),
      inputIds: uuidList(conversionOrder, 'inputIds'),
      outputIds: uuidList(conversionOrder, 'outputIds'),
      attributionIds: uuidList(conversionOrder, 'attributionIds'),
      lossIds: uuidList(conversionOrder, 'lossIds'),
      subcontractReceiptIds: uuidList(body.subcontractOrder, 'subcontractReceiptIds'),
      sourceAllocationIds: uuidList(conversionOrder, 'sourceAllocationIds'),
      inventoryTxnIds: uuidList(conversionOrder, 'inventoryTxnIds'),
      reconciliationArchive: { ...body.completeReconciliation },
      qualificationGranted: false,
      financialPaymentRequested: false,
      externalActuationRequested: false,
    },
  };
}

/**
 * handler 层入口：校验 -> 幂等判定 -> 关单 -> 回执。
 * 重复提交（同 idempotencyKey 且同载荷）返回首次回执，不产生新快照。
 */
export function handleCloseOrder(raw: unknown, deps: CloseOrderDeps = {}): CloseOrderOutcome {
  const validated = validateCloseOrderRequest(raw);
  if (!validated.ok) {
    return failureOutcome(validated.code, validated.message, validated.field);
  }

  const body = validated.value;
  const store = deps.store ?? defaultCloseOrderStore;
  const fingerprint = fingerprintOf(body);

  const existing = store.findByIdempotencyKey(body.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      return failureOutcome(
        'IDEMPOTENCY_CONFLICT',
        `idempotencyKey "${body.idempotencyKey}" has already been used with a different payload`,
        'idempotencyKey',
      );
    }
    return { ok: true, httpStatus: 200, body: existing.response };
  }

  const conversionOrderId = resolveObservedId(body.conversionOrder);
  const subcontractOrderId = resolveObservedId(body.subcontractOrder);

  const alreadyClosed = store.findByConversionOrderId(conversionOrderId);
  if (alreadyClosed !== undefined) {
    return failureOutcome(
      'ALREADY_CLOSED',
      `conversion order ${conversionOrderId} is already closed (receipt ${alreadyClosed.response.receiptId})`,
      'conversionOrder',
    );
  }

  const completedAt = deps.clock ? deps.clock() : new Date();
  if (Number.isNaN(completedAt.getTime())) {
    return failureOutcome('INTERNAL', 'clock returned an invalid date');
  }

  const response = buildResponse(body, { conversionOrderId, subcontractOrderId }, completedAt);
  if (!DATE_TIME_RE.test(response.completedAt)) {
    return failureOutcome('INTERNAL', 'failed to produce an RFC 3339 completedAt timestamp');
  }

  store.save(body.idempotencyKey, { fingerprint, conversionOrderId, response });
  return { ok: true, httpStatus: 200, body: response };
}
