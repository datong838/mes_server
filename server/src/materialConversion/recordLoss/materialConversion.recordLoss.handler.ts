import { randomUUID } from 'node:crypto';

/** 冻结契约 API 标识 */
export const API_ID = 'materialConversion.recordLoss' as const;
/** 冻结契约 schema 版本常量 */
export const RECORD_LOSS_SCHEMA_VERSION = 'u21-material-conversion.design.1' as const;

export type SchemaVersion = typeof RECORD_LOSS_SCHEMA_VERSION;
export type ConversionState = 'open' | 'closed';
/** document.ref 在冻结契约中未展开，按宽松对象处理 */
export type DocumentRef = Record<string, unknown>;

export interface MeasuredQuantity {
  readonly value: number;
  readonly unit: string | null;
}

export interface ObservedConversionOrder {
  readonly conversionOrderId: string;
  readonly subcontractOrderId: string;
  readonly rootVersion: string;
  readonly state: ConversionState;
}

export interface RecordLossRequest {
  readonly schemaVersion: SchemaVersion;
  readonly idempotencyKey: string;
  readonly approvalBindingId: string;
  readonly policyRevisionId: string;
  readonly sourceContext: DocumentRef;
  readonly reason: string;
  readonly conversionOrder: ObservedConversionOrder;
  readonly batchId: string;
  readonly inputId: string;
  readonly quantity: MeasuredQuantity;
  readonly reasonCode: string;
  readonly physicalEvidence: DocumentRef;
}

export interface RecordLossResult {
  conversionOrderId: string;
  subcontractOrderId: string;
  rootVersion: string;
  state: ConversionState;
  resolutionId: string;
  batchId: string | null;
  inputIds: string[];
  outputIds: string[];
  attributionIds: string[];
  lossIds: string[];
  subcontractReceiptIds: string[];
  sourceAllocationIds: string[];
  inventoryTxnIds: string[];
  reconciliationArchive: DocumentRef;
  qualificationGranted: false;
  financialPaymentRequested: false;
  externalActuationRequested: false;
}

export interface RecordLossResponse {
  schemaVersion: SchemaVersion;
  receiptId: string;
  snapshotId: string;
  completedAt: string;
  replayed: false;
  result: RecordLossResult;
}

export type RecordLossErrorCode =
  | 'VALIDATION_FAILED'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'BATCH_NOT_FOUND'
  | 'INPUT_NOT_FOUND'
  | 'INPUT_BATCH_MISMATCH'
  | 'CONVERSION_ORDER_MISMATCH'
  | 'INSUFFICIENT_INPUT_QUANTITY'
  | 'PERSISTENCE_FAILED';

export class RecordLossError extends Error {
  readonly code: RecordLossErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: RecordLossErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RecordLossError';
    this.code = code;
    this.details = details;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOT_VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;

const REQUEST_FIELDS = [
  'schemaVersion',
  'idempotencyKey',
  'approvalBindingId',
  'policyRevisionId',
  'sourceContext',
  'reason',
  'conversionOrder',
  'batchId',
  'inputId',
  'quantity',
  'reasonCode',
  'physicalEvidence',
] as const;
const REQUEST_FIELD_SET: ReadonlySet<string> = new Set<string>(REQUEST_FIELDS);

function fail(field: string, message: string): never {
  throw new RecordLossError('VALIDATION_FAILED', `${field} ${message}`, { field });
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(field, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    fail(field, 'must be a string');
  }
  if (value.length < minLength) {
    fail(field, `must be at least ${minLength} characters long`);
  }
  if (value.length > maxLength) {
    fail(field, `must be at most ${maxLength} characters long`);
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  const candidate = requireString(value, field, 1, 64);
  if (!UUID_PATTERN.test(candidate)) {
    fail(field, 'must be a uuid');
  }
  return candidate;
}

function parseDocumentRef(value: unknown, field: string): DocumentRef {
  const record = asRecord(value, field);
  if (Object.keys(record).length === 0) {
    fail(field, 'must not be an empty object');
  }
  return record;
}

function parseConversionOrder(value: unknown): ObservedConversionOrder {
  const record = asRecord(value, 'conversionOrder');
  const conversionOrderId = requireUuid(record['conversionOrderId'], 'conversionOrder.conversionOrderId');
  const subcontractOrderId = requireUuid(record['subcontractOrderId'], 'conversionOrder.subcontractOrderId');

  const rootVersionRaw = record['rootVersion'];
  if (typeof rootVersionRaw !== 'string') {
    fail('conversionOrder.rootVersion', 'must be a string');
  }
  if (!ROOT_VERSION_PATTERN.test(rootVersionRaw)) {
    fail('conversionOrder.rootVersion', 'must match ^[1-9][0-9]{0,18}$');
  }

  const stateRaw = record['state'];
  if (stateRaw !== 'open' && stateRaw !== 'closed') {
    fail('conversionOrder.state', "must be 'open' or 'closed'");
  }

  return { conversionOrderId, subcontractOrderId, rootVersion: rootVersionRaw, state: stateRaw };
}

function parseQuantity(value: unknown): MeasuredQuantity {
  const record = asRecord(value, 'quantity');
  const amount = record['value'];
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    fail('quantity.value', 'must be a positive finite number');
  }

  const unitRaw = record['unit'];
  if (unitRaw === undefined || unitRaw === null) {
    return { value: amount, unit: null };
  }
  if (typeof unitRaw !== 'string' || unitRaw.length === 0 || unitRaw.length > 32) {
    fail('quantity.unit', 'must be a non-empty string of at most 32 characters');
  }
  return { value: amount, unit: unitRaw };
}

/**
 * 按冻结的 materialConversion.recordLoss.request.schema.json 做严格入参校验。
 * additionalProperties=false，任何未知字段直接拒绝。
 */
export function parseRecordLossRequest(raw: unknown): RecordLossRequest {
  const body = asRecord(raw, '$');

  for (const key of Object.keys(body)) {
    if (!REQUEST_FIELD_SET.has(key)) {
      fail(key, 'is not an allowed property (additionalProperties: false)');
    }
  }

  const schemaVersionRaw = body['schemaVersion'];
  if (schemaVersionRaw !== RECORD_LOSS_SCHEMA_VERSION) {
    fail('schemaVersion', `must be "${RECORD_LOSS_SCHEMA_VERSION}"`);
  }

  const idempotencyKey = requireString(body['idempotencyKey'], 'idempotencyKey', 1, 128);
  const approvalBindingId = requireUuid(body['approvalBindingId'], 'approvalBindingId');
  const policyRevisionId = requireUuid(body['policyRevisionId'], 'policyRevisionId');
  const sourceContext = parseDocumentRef(body['sourceContext'], 'sourceContext');
  const reason = requireString(body['reason'], 'reason', 1, 2000);
  const conversionOrder = parseConversionOrder(body['conversionOrder']);
  const batchId = requireUuid(body['batchId'], 'batchId');
  const inputId = requireUuid(body['inputId'], 'inputId');
  const quantity = parseQuantity(body['quantity']);
  const reasonCode = requireString(body['reasonCode'], 'reasonCode', 1, 64);
  const physicalEvidence = parseDocumentRef(body['physicalEvidence'], 'physicalEvidence');

  return {
    schemaVersion: RECORD_LOSS_SCHEMA_VERSION,
    idempotencyKey,
    approvalBindingId,
    policyRevisionId,
    sourceContext,
    reason,
    conversionOrder,
    batchId,
    inputId,
    quantity,
    reasonCode,
    physicalEvidence,
  };
}

/* ------------------------------ 数据访问端口 ------------------------------ */

export interface BatchSnapshot {
  readonly batchId: string;
  readonly conversionOrderId: string;
  readonly state: ConversionState;
}

export interface InputSnapshot {
  readonly inputId: string;
  readonly batchId: string;
  readonly availableQuantity: number;
}

export interface LossRecord {
  lossId: string;
  batchId: string;
  inputId: string;
  conversionOrderId: string;
  quantity: number;
  unit: string | null;
  reasonCode: string;
  reason: string;
  sourceContext: DocumentRef;
  physicalEvidence: DocumentRef;
  idempotencyKey: string;
  recordedAt: string;
}

export interface RecordLossRepo {
  getBatch(batchId: string): Promise<BatchSnapshot | null>;
  getInput(inputId: string): Promise<InputSnapshot | null>;
  insertLoss(record: LossRecord): Promise<void>;
  listLossesByBatch(batchId: string): Promise<readonly LossRecord[]>;
}

export interface IdempotencyEntry {
  readonly fingerprint: string;
  readonly response: RecordLossResponse;
}

export interface IdempotencyStore {
  get(key: string): Promise<IdempotencyEntry | null>;
  put(key: string, entry: IdempotencyEntry): Promise<void>;
}

export interface RecordLossDeps {
  readonly repo: RecordLossRepo;
  readonly idempotency: IdempotencyStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export type RecordLossHandler = (raw: unknown) => Promise<RecordLossResponse>;

/* ------------------------------ 内存实现（可替换） ------------------------------ */

export interface InMemoryRepoOptions {
  readonly batches?: readonly BatchSnapshot[];
  readonly inputs?: readonly InputSnapshot[];
}

export interface InMemoryRecordLossRepo extends RecordLossRepo {
  readonly losses: LossRecord[];
}

export function createInMemoryRepo(options: InMemoryRepoOptions = {}): InMemoryRecordLossRepo {
  const batches = new Map<string, BatchSnapshot>();
  for (const batch of options.batches ?? []) {
    batches.set(batch.batchId, batch);
  }
  const inputs = new Map<string, InputSnapshot>();
  for (const input of options.inputs ?? []) {
    inputs.set(input.inputId, input);
  }
  const losses: LossRecord[] = [];

  return {
    losses,
    async getBatch(batchId) {
      return batches.get(batchId) ?? null;
    },
    async getInput(inputId) {
      return inputs.get(inputId) ?? null;
    },
    async insertLoss(record) {
      losses.push(record);
    },
    async listLossesByBatch(batchId) {
      return losses.filter((loss) => loss.batchId === batchId);
    },
  };
}

export interface InMemoryIdempotencyStore extends IdempotencyStore {
  readonly entries: Map<string, IdempotencyEntry>;
}

export function createInMemoryIdempotencyStore(): InMemoryIdempotencyStore {
  const entries = new Map<string, IdempotencyEntry>();
  return {
    entries,
    async get(key) {
      return entries.get(key) ?? null;
    },
    async put(key, entry) {
      entries.set(key, entry);
    },
  };
}

/* ------------------------------ 内部工具 ------------------------------ */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function fingerprintRequest(request: RecordLossRequest): string {
  return stableStringify(request);
}

function cloneResponse(response: RecordLossResponse): RecordLossResponse {
  return JSON.parse(JSON.stringify(response)) as RecordLossResponse;
}

function buildArchive(evidence: DocumentRef, archiveId: string): DocumentRef {
  return { ...evidence, role: 'reconciliation_archive', archiveId };
}

function createDefaultDeps(): RecordLossDeps {
  return { repo: createInMemoryRepo(), idempotency: createInMemoryIdempotencyStore() };
}

/* ------------------------------ handler / service ------------------------------ */

/**
 * 记录物料损耗。
 * 分层：handler 负责入参校验 + 编排；service 逻辑（幂等、业务校验、组装响应）与
 * repo（数据访问端口）在本文件内聚但职责分离，全部错误通过 RecordLossError.code 暴露。
 */
export function createRecordLossHandler(deps: RecordLossDeps = createDefaultDeps()): RecordLossHandler {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function handleRecordLoss(raw: unknown): Promise<RecordLossResponse> {
    const request = parseRecordLossRequest(raw);
    const fingerprint = fingerprintRequest(request);

    // 幂等：先查回放，再走业务
    const existing = await deps.idempotency.get(request.idempotencyKey);
    if (existing !== null) {
      if (existing.fingerprint !== fingerprint) {
        throw new RecordLossError(
          'IDEMPOTENCY_KEY_CONFLICT',
          `idempotencyKey ${request.idempotencyKey} was already used with a different payload`,
          { idempotencyKey: request.idempotencyKey },
        );
      }
      return cloneResponse(existing.response);
    }

    const batch = await deps.repo.getBatch(request.batchId);
    if (batch === null) {
      throw new RecordLossError('BATCH_NOT_FOUND', `batch ${request.batchId} does not exist`, {
        batchId: request.batchId,
      });
    }

    const input = await deps.repo.getInput(request.inputId);
    if (input === null) {
      throw new RecordLossError('INPUT_NOT_FOUND', `input ${request.inputId} does not exist`, {
        inputId: request.inputId,
      });
    }
    if (input.batchId !== request.batchId) {
      throw new RecordLossError(
        'INPUT_BATCH_MISMATCH',
        `input ${request.inputId} does not belong to batch ${request.batchId}`,
        { inputId: request.inputId, batchId: request.batchId, inputBatchId: input.batchId },
      );
    }
    if (batch.conversionOrderId !== request.conversionOrder.conversionOrderId) {
      throw new RecordLossError(
        'CONVERSION_ORDER_MISMATCH',
        `batch ${request.batchId} does not belong to conversion order ${request.conversionOrder.conversionOrderId}`,
        {
          batchId: request.batchId,
          conversionOrderId: request.conversionOrder.conversionOrderId,
          batchConversionOrderId: batch.conversionOrderId,
        },
      );
    }
    if (input.availableQuantity < request.quantity.value) {
      throw new RecordLossError(
        'INSUFFICIENT_INPUT_QUANTITY',
        `loss quantity ${request.quantity.value} exceeds available quantity ${input.availableQuantity}`,
        { availableQuantity: input.availableQuantity, requestedQuantity: request.quantity.value },
      );
    }

    const completedAt = now().toISOString();
    const lossId = newId();
    const lossRecord: LossRecord = {
      lossId,
      batchId: request.batchId,
      inputId: request.inputId,
      conversionOrderId: request.conversionOrder.conversionOrderId,
      quantity: request.quantity.value,
      unit: request.quantity.unit,
      reasonCode: request.reasonCode,
      reason: request.reason,
      sourceContext: request.sourceContext,
      physicalEvidence: request.physicalEvidence,
      idempotencyKey: request.idempotencyKey,
      recordedAt: completedAt,
    };

    try {
      await deps.repo.insertLoss(lossRecord);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown persistence error';
      throw new RecordLossError('PERSISTENCE_FAILED', `failed to persist loss record: ${message}`, {
        batchId: request.batchId,
        inputId: request.inputId,
      });
    }

    const response: RecordLossResponse = {
      schemaVersion: RECORD_LOSS_SCHEMA_VERSION,
      receiptId: newId(),
      snapshotId: newId(),
      completedAt,
      replayed: false,
      result: {
        conversionOrderId: request.conversionOrder.conversionOrderId,
        subcontractOrderId: request.conversionOrder.subcontractOrderId,
        rootVersion: request.conversionOrder.rootVersion,
        state: request.conversionOrder.state,
        resolutionId: newId(),
        batchId: request.batchId,
        inputIds: [request.inputId],
        outputIds: [],
        attributionIds: [],
        lossIds: [lossId],
        subcontractReceiptIds: [],
        sourceAllocationIds: [],
        inventoryTxnIds: [newId()],
        reconciliationArchive: buildArchive(request.physicalEvidence, newId()),
        qualificationGranted: false,
        financialPaymentRequested: false,
        externalActuationRequested: false,
      },
    };

    await deps.idempotency.put(request.idempotencyKey, { fingerprint, response });
    return cloneResponse(response);
  };
}

/** 默认装配（内存端口），供路由层直接挂载或在测试中被替换。 */
export const recordLossHandler: RecordLossHandler = createRecordLossHandler();
