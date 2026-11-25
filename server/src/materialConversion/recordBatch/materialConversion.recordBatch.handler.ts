/**
 * materialConversion.recordBatch — 材料转换（委托加工）批次入账
 *
 * 契约（冻结、只读）：
 *   cloud/contracts/schemas/materialConversion.recordBatch.request.schema.json
 *   cloud/contracts/schemas/materialConversion.recordBatch.response.schema.json
 *
 * 分层：
 *   validation —— 严格按 request schema 校验（additionalProperties=false、长度、format、枚举）
 *   service    —— 编排批次入账，生成 receipt / snapshot / 结果 id 集合与 rootVersion
 *   repo       —— 幂等存储：idempotencyKey -> { payload 指纹, 已冻结响应 }
 */
import { randomUUID } from 'node:crypto';

export const MATERIAL_CONVERSION_SCHEMA_VERSION = 'u21-material-conversion.design.1' as const;

export type MaterialConversionErrorCode = 'INVALID_REQUEST' | 'IDEMPOTENCY_CONFLICT';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class MaterialConversionError extends Error {
  readonly code: MaterialConversionErrorCode;
  readonly issues: readonly ValidationIssue[];

  constructor(code: MaterialConversionErrorCode, message: string, issues: readonly ValidationIssue[] = []) {
    super(message);
    this.name = 'MaterialConversionError';
    this.code = code;
    this.issues = issues;
  }
}

export type JsonObject = { readonly [key: string]: unknown };
export type DocumentRef = JsonObject;
export type ObservedOrderRef = JsonObject;
export type InputLine = JsonObject;

export interface RecordBatchRequest {
  readonly schemaVersion: typeof MATERIAL_CONVERSION_SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly approvalBindingId: string;
  readonly policyRevisionId: string;
  readonly sourceContext: DocumentRef;
  readonly reason: string;
  readonly conversionOrder: ObservedOrderRef;
  readonly subcontractOrder: ObservedOrderRef;
  readonly sourceNamespace: string;
  readonly sourceEventKey: string;
  readonly supplierBatchReference: string;
  readonly occurredAt: string;
  readonly physicalEvidence: DocumentRef;
  readonly inputs: readonly InputLine[];
}

export interface RecordBatchResult {
  readonly conversionOrderId: string;
  readonly subcontractOrderId: string;
  readonly rootVersion: string;
  readonly state: 'open' | 'closed';
  readonly resolutionId: string;
  readonly batchId: string | null;
  readonly inputIds: readonly string[];
  readonly outputIds: readonly string[];
  readonly attributionIds: readonly string[];
  readonly lossIds: readonly string[];
  readonly subcontractReceiptIds: readonly string[];
  readonly sourceAllocationIds: readonly string[];
  readonly inventoryTxnIds: readonly string[];
  readonly reconciliationArchive: DocumentRef;
  readonly qualificationGranted: false;
  readonly financialPaymentRequested: false;
  readonly externalActuationRequested: false;
}

export interface RecordBatchResponse {
  readonly schemaVersion: typeof MATERIAL_CONVERSION_SCHEMA_VERSION;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: RecordBatchResult;
}

const REQUEST_KEYS: readonly string[] = [
  'schemaVersion',
  'idempotencyKey',
  'approvalBindingId',
  'policyRevisionId',
  'sourceContext',
  'reason',
  'conversionOrder',
  'subcontractOrder',
  'sourceNamespace',
  'sourceEventKey',
  'supplierBatchReference',
  'occurredAt',
  'physicalEvidence',
  'inputs',
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const MAX_INPUT_LINES = 500;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function invalidRequest(message: string, issues: readonly ValidationIssue[]): MaterialConversionError {
  return new MaterialConversionError('INVALID_REQUEST', message, issues);
}

function requireDefined<T>(value: T | undefined, path: string): T {
  if (value === undefined) {
    throw invalidRequest('request is missing a valid value at ' + path, [{ path, message: 'required' }]);
  }
  return value;
}

export function validateRecordBatchRequest(raw: unknown): RecordBatchRequest {
  if (!isPlainObject(raw)) {
    throw invalidRequest('request body must be a JSON object', [{ path: '$', message: 'expected object' }]);
  }
  const body: JsonObject = raw;
  const issues: ValidationIssue[] = [];
  const push = (path: string, message: string): void => {
    issues.push({ path, message });
  };

  for (const key of Object.keys(body)) {
    if (!REQUEST_KEYS.includes(key)) {
      push(key, 'additional property is not allowed');
    }
  }

  const readString = (path: string, minLength: number, maxLength: number): string | undefined => {
    const value = body[path];
    if (typeof value !== 'string') {
      push(path, 'must be a string');
      return undefined;
    }
    const length = codePointLength(value);
    if (length < minLength || length > maxLength) {
      push(path, 'length must be between ' + String(minLength) + ' and ' + String(maxLength));
      return undefined;
    }
    return value;
  };

  const readUuid = (path: string): string | undefined => {
    const value = body[path];
    if (typeof value !== 'string') {
      push(path, 'must be a string');
      return undefined;
    }
    if (!UUID_PATTERN.test(value)) {
      push(path, 'must be a uuid');
      return undefined;
    }
    return value;
  };

  const readDateTime = (path: string): string | undefined => {
    const value = body[path];
    if (typeof value !== 'string') {
      push(path, 'must be a string');
      return undefined;
    }
    if (!DATE_TIME_PATTERN.test(value)) {
      push(path, 'must be an ISO-8601 date-time with an explicit offset');
      return undefined;
    }
    return value;
  };

  const readObject = (path: string): JsonObject | undefined => {
    const value = body[path];
    if (!isPlainObject(value)) {
      push(path, 'must be an object');
      return undefined;
    }
    return value;
  };

  if (body['schemaVersion'] !== MATERIAL_CONVERSION_SCHEMA_VERSION) {
    push('schemaVersion', 'must equal ' + MATERIAL_CONVERSION_SCHEMA_VERSION);
  }

  const idempotencyKey = readString('idempotencyKey', 1, 128);
  const approvalBindingId = readUuid('approvalBindingId');
  const policyRevisionId = readUuid('policyRevisionId');
  const sourceContext = readObject('sourceContext');
  const reason = readString('reason', 1, 2000);
  const conversionOrder = readObject('conversionOrder');
  const subcontractOrder = readObject('subcontractOrder');
  const sourceNamespace = readString('sourceNamespace', 1, 128);
  const sourceEventKey = readString('sourceEventKey', 1, 128);
  const supplierBatchReference = readString('supplierBatchReference', 1, 128);
  const occurredAt = readDateTime('occurredAt');
  const physicalEvidence = readObject('physicalEvidence');

  const rawInputs = body['inputs'];
  let inputs: InputLine[] | undefined;
  if (!Array.isArray(rawInputs)) {
    push('inputs', 'must be an array');
  } else if (rawInputs.length < 1 || rawInputs.length > MAX_INPUT_LINES) {
    push('inputs', 'must contain between 1 and ' + String(MAX_INPUT_LINES) + ' items');
  } else {
    const items: InputLine[] = [];
    rawInputs.forEach((item: unknown, index: number) => {
      if (!isPlainObject(item)) {
        push('inputs[' + String(index) + ']', 'must be an object');
        return;
      }
      items.push(item);
    });
    if (items.length === rawInputs.length) {
      inputs = items;
    }
  }

  if (issues.length > 0) {
    throw invalidRequest('request does not satisfy materialConversion.recordBatch.request schema', issues);
  }

  return {
    schemaVersion: MATERIAL_CONVERSION_SCHEMA_VERSION,
    idempotencyKey: requireDefined(idempotencyKey, 'idempotencyKey'),
    approvalBindingId: requireDefined(approvalBindingId, 'approvalBindingId'),
    policyRevisionId: requireDefined(policyRevisionId, 'policyRevisionId'),
    sourceContext: requireDefined(sourceContext, 'sourceContext'),
    reason: requireDefined(reason, 'reason'),
    conversionOrder: requireDefined(conversionOrder, 'conversionOrder'),
    subcontractOrder: requireDefined(subcontractOrder, 'subcontractOrder'),
    sourceNamespace: requireDefined(sourceNamespace, 'sourceNamespace'),
    sourceEventKey: requireDefined(sourceEventKey, 'sourceEventKey'),
    supplierBatchReference: requireDefined(supplierBatchReference, 'supplierBatchReference'),
    occurredAt: requireDefined(occurredAt, 'occurredAt'),
    physicalEvidence: requireDefined(physicalEvidence, 'physicalEvidence'),
    inputs: requireDefined(inputs, 'inputs'),
  };
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item: unknown) => stableStringify(item)).join(',') + ']';
  }
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .map((key) => JSON.stringify(key) + ':' + stableStringify(record[key]));
  return '{' + parts.join(',') + '}';
}

export interface StoredBatchReceipt {
  readonly fingerprint: string;
  readonly response: RecordBatchResponse;
}

export interface MaterialConversionRepo {
  findByIdempotencyKey(idempotencyKey: string): StoredBatchReceipt | undefined;
  saveReceipt(idempotencyKey: string, receipt: StoredBatchReceipt): void;
  nextRootVersion(conversionOrderId: string): string;
}

export class InMemoryMaterialConversionRepo implements MaterialConversionRepo {
  private readonly receipts = new Map<string, StoredBatchReceipt>();
  private readonly versions = new Map<string, number>();

  findByIdempotencyKey(idempotencyKey: string): StoredBatchReceipt | undefined {
    return this.receipts.get(idempotencyKey);
  }

  saveReceipt(idempotencyKey: string, receipt: StoredBatchReceipt): void {
    this.receipts.set(idempotencyKey, receipt);
  }

  nextRootVersion(conversionOrderId: string): string {
    const next = (this.versions.get(conversionOrderId) ?? 0) + 1;
    this.versions.set(conversionOrderId, next);
    return String(next);
  }
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDependencies {
  readonly repo?: MaterialConversionRepo;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
}

function pickUuid(source: JsonObject, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && UUID_PATTERN.test(value)) {
      return value;
    }
  }
  return undefined;
}

export class MaterialConversionRecordBatchHandler {
  private readonly repo: MaterialConversionRepo;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;

  constructor(dependencies: HandlerDependencies = {}) {
    this.repo = dependencies.repo ?? new InMemoryMaterialConversionRepo();
    this.clock = dependencies.clock ?? { now: () => new Date() };
    this.idGenerator = dependencies.idGenerator ?? { next: () => randomUUID() };
  }

  handle(raw: unknown): RecordBatchResponse {
    const request = validateRecordBatchRequest(raw);
    const fingerprint = stableStringify(request);

    const existing = this.repo.findByIdempotencyKey(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new MaterialConversionError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey ' + request.idempotencyKey + ' was already used with a different payload',
          [{ path: 'idempotencyKey', message: 'payload fingerprint does not match the stored receipt' }],
        );
      }
      return existing.response;
    }

    const conversionOrderId =
      pickUuid(request.conversionOrder, ['conversionOrderId', 'orderId', 'id']) ?? this.idGenerator.next();
    const subcontractOrderId =
      pickUuid(request.subcontractOrder, ['subcontractOrderId', 'orderId', 'id']) ?? this.idGenerator.next();
    const rootVersion = this.repo.nextRootVersion(conversionOrderId);
    const inputIds = request.inputs.map(() => this.idGenerator.next());

    const result: RecordBatchResult = {
      conversionOrderId,
      subcontractOrderId,
      rootVersion,
      state: 'open',
      resolutionId: this.idGenerator.next(),
      batchId: null,
      inputIds,
      outputIds: [],
      attributionIds: [],
      lossIds: [],
      subcontractReceiptIds: [],
      sourceAllocationIds: [],
      inventoryTxnIds: [],
      reconciliationArchive: { ...request.physicalEvidence },
      qualificationGranted: false,
      financialPaymentRequested: false,
      externalActuationRequested: false,
    };

    const response: RecordBatchResponse = {
      schemaVersion: MATERIAL_CONVERSION_SCHEMA_VERSION,
      receiptId: this.idGenerator.next(),
      snapshotId: this.idGenerator.next(),
      completedAt: this.clock.now().toISOString(),
      replayed: false,
      result,
    };

    this.repo.saveReceipt(request.idempotencyKey, { fingerprint, response });
    return response;
  }
}

const defaultHandler = new MaterialConversionRecordBatchHandler();

export function recordBatch(raw: unknown): RecordBatchResponse {
  return defaultHandler.handle(raw);
}

export default recordBatch;
