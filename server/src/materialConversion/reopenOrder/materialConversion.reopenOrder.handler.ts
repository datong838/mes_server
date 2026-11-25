import { createHash, randomUUID } from 'node:crypto';

/**
 * M-materialConversion / materialConversion.reopenOrder
 *
 * Re-opens a previously closed material conversion order.
 *
 * Layering (kept in one file per task card, but strictly separated):
 *   - validation  : parseRequest + read* helpers (input validation, error codes)
 *   - service     : buildResponse (business decision: state -> "open", snapshot/receipt)
 *   - repo        : ReopenOrderRepo / createInMemoryReopenOrderRepo (persistence + idempotency store)
 *   - handler     : reopenOrder (orchestration)
 */

export const SCHEMA_VERSION = 'u21-material-conversion.design.1' as const;
export type SchemaVersion = typeof SCHEMA_VERSION;

export const ERROR_CODES = {
  invalidRequest: 'MCM_REOPEN_INVALID_REQUEST',
  idempotencyConflict: 'MCM_REOPEN_IDEMPOTENCY_CONFLICT',
  internal: 'MCM_REOPEN_INTERNAL',
} as const;
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOT_VERSION_RE = /^[1-9][0-9]{0,18}$/;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_REASON_LENGTH = 2000;
const MAX_ID_ARRAY_LENGTH = 500;
const DEFAULT_ROOT_VERSION = '1';

const REQUEST_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'approvalBindingId',
  'policyRevisionId',
  'sourceContext',
  'reason',
  'conversionOrder',
  'closedResolutionId',
  'impactAssessment',
] as const;

const ORDER_STATES = ['open', 'closed'] as const;
export type ConversionOrderState = (typeof ORDER_STATES)[number];

/* -------------------------------------------------------------------------- */
/* errors                                                                      */
/* -------------------------------------------------------------------------- */

export class ReopenOrderValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'ReopenOrderValidationError';
    this.path = path;
  }
}

function fail(path: string, message: string): never {
  throw new ReopenOrderValidationError(path, message);
}

/* -------------------------------------------------------------------------- */
/* generic helpers                                                             */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deriveUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = '8';
  const joined = hex.join('');
  return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20, 32)}`;
}

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`);
    return `{${parts.join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 'null' : serialized;
}

/* -------------------------------------------------------------------------- */
/* field readers (validation primitives)                                       */
/* -------------------------------------------------------------------------- */

function readString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  minLength: number,
  maxLength: number,
): string {
  const value = obj[key];
  if (typeof value !== 'string') fail(path, 'must be a string');
  if (value.length < minLength) fail(path, `must contain at least ${minLength} character(s)`);
  if (value.length > maxLength) fail(path, `must contain at most ${maxLength} character(s)`);
  return value;
}

function readUuid(obj: Record<string, unknown>, key: string, path: string): string {
  const value = obj[key];
  if (typeof value !== 'string') fail(path, 'must be a string');
  if (!UUID_RE.test(value)) fail(path, 'must be a uuid');
  return value;
}

function readOptionalUuid(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  return readUuid(obj, key, path);
}

function readOptionalNullableUuid(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | null | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  if (obj[key] === null) return null;
  return readUuid(obj, key, path);
}

function readOptionalRootVersion(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const value = obj[key];
  if (typeof value !== 'string') fail(path, 'must be a string');
  if (!ROOT_VERSION_RE.test(value)) fail(path, 'must be a positive integer string');
  return value;
}

function readOptionalState(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): ConversionOrderState | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const value = obj[key];
  if (typeof value !== 'string' || !(ORDER_STATES as readonly string[]).includes(value)) {
    fail(path, `must be one of ${ORDER_STATES.join(' | ')}`);
  }
  return value as ConversionOrderState;
}

function readUuidArray(obj: Record<string, unknown>, key: string, path: string): string[] {
  if (!(key in obj) || obj[key] === undefined) return [];
  const value = obj[key];
  if (!Array.isArray(value)) fail(path, 'must be an array');
  if (value.length > MAX_ID_ARRAY_LENGTH) {
    fail(path, `must contain at most ${MAX_ID_ARRAY_LENGTH} item(s)`);
  }
  const items: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = value[index];
    if (typeof item !== 'string' || !UUID_RE.test(item)) fail(`${path}[${index}]`, 'must be a uuid');
    items.push(item);
  }
  return items;
}

function readDocumentRef(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(path, 'must be an object');
  const keys = Object.keys(value);
  if (keys.length === 0) fail(path, 'must not be an empty object');
  const idKeys = ['documentId', 'id'];
  const present = idKeys.filter((key) => key in value && value[key] !== undefined);
  const chosen = present[0];
  if (chosen === undefined) fail(path, 'must contain documentId or id');
  readUuid(value, chosen, `${path}.${chosen}`);
  return value;
}

/* -------------------------------------------------------------------------- */
/* request contract                                                            */
/* -------------------------------------------------------------------------- */

export interface ObservedConversionOrder {
  conversionOrderId: string;
  subcontractOrderId?: string;
  rootVersion?: string;
  state?: ConversionOrderState;
  resolutionId?: string;
  batchId?: string | null;
  inputIds: string[];
  outputIds: string[];
  attributionIds: string[];
  lossIds: string[];
  subcontractReceiptIds: string[];
  sourceAllocationIds: string[];
  inventoryTxnIds: string[];
  reconciliationArchive?: Record<string, unknown>;
}

export interface ReopenOrderRequest {
  schemaVersion: SchemaVersion;
  idempotencyKey: string;
  approvalBindingId: string;
  policyRevisionId: string;
  sourceContext: Record<string, unknown>;
  reason: string;
  conversionOrder: ObservedConversionOrder;
  closedResolutionId: string;
  impactAssessment: Record<string, unknown>;
}

function parseObservedConversionOrder(raw: unknown): ObservedConversionOrder {
  if (!isPlainObject(raw)) fail('$.conversionOrder', 'must be an object');

  const observed: ObservedConversionOrder = {
    conversionOrderId: readUuid(raw, 'conversionOrderId', '$.conversionOrder.conversionOrderId'),
    inputIds: readUuidArray(raw, 'inputIds', '$.conversionOrder.inputIds'),
    outputIds: readUuidArray(raw, 'outputIds', '$.conversionOrder.outputIds'),
    attributionIds: readUuidArray(raw, 'attributionIds', '$.conversionOrder.attributionIds'),
    lossIds: readUuidArray(raw, 'lossIds', '$.conversionOrder.lossIds'),
    subcontractReceiptIds: readUuidArray(
      raw,
      'subcontractReceiptIds',
      '$.conversionOrder.subcontractReceiptIds',
    ),
    sourceAllocationIds: readUuidArray(
      raw,
      'sourceAllocationIds',
      '$.conversionOrder.sourceAllocationIds',
    ),
    inventoryTxnIds: readUuidArray(raw, 'inventoryTxnIds', '$.conversionOrder.inventoryTxnIds'),
  };

  const subcontractOrderId = readOptionalUuid(
    raw,
    'subcontractOrderId',
    '$.conversionOrder.subcontractOrderId',
  );
  if (subcontractOrderId !== undefined) observed.subcontractOrderId = subcontractOrderId;

  const rootVersion = readOptionalRootVersion(raw, 'rootVersion', '$.conversionOrder.rootVersion');
  if (rootVersion !== undefined) observed.rootVersion = rootVersion;

  const state = readOptionalState(raw, 'state', '$.conversionOrder.state');
  if (state !== undefined) observed.state = state;

  const resolutionId = readOptionalUuid(raw, 'resolutionId', '$.conversionOrder.resolutionId');
  if (resolutionId !== undefined) observed.resolutionId = resolutionId;

  const batchId = readOptionalNullableUuid(raw, 'batchId', '$.conversionOrder.batchId');
  if (batchId !== undefined) observed.batchId = batchId;

  if ('reconciliationArchive' in raw && raw.reconciliationArchive !== undefined) {
    observed.reconciliationArchive = readDocumentRef(
      raw.reconciliationArchive,
      '$.conversionOrder.reconciliationArchive',
    );
  }

  return observed;
}

export function parseRequest(rawRequest: unknown): ReopenOrderRequest {
  if (!isPlainObject(rawRequest)) fail('$', 'request body must be an object');

  for (const key of Object.keys(rawRequest)) {
    if (!(REQUEST_KEYS as readonly string[]).includes(key)) {
      fail(`$.${key}`, 'is not an allowed property');
    }
  }
  for (const key of REQUEST_KEYS) {
    if (!(key in rawRequest)) fail(`$.${key}`, 'is required');
  }
  if (rawRequest.schemaVersion !== SCHEMA_VERSION) {
    fail('$.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  const idempotencyKey = readString(
    rawRequest,
    'idempotencyKey',
    '$.idempotencyKey',
    1,
    MAX_IDEMPOTENCY_KEY_LENGTH,
  );
  if (idempotencyKey.trim().length === 0) fail('$.idempotencyKey', 'must not be blank');

  const approvalBindingId = readUuid(rawRequest, 'approvalBindingId', '$.approvalBindingId');
  const policyRevisionId = readUuid(rawRequest, 'policyRevisionId', '$.policyRevisionId');
  const sourceContext = readDocumentRef(rawRequest.sourceContext, '$.sourceContext');

  const reason = readString(rawRequest, 'reason', '$.reason', 1, MAX_REASON_LENGTH);
  if (reason.trim().length === 0) fail('$.reason', 'must not be blank');

  const conversionOrder = parseObservedConversionOrder(rawRequest.conversionOrder);
  const closedResolutionId = readUuid(rawRequest, 'closedResolutionId', '$.closedResolutionId');
  const impactAssessment = readDocumentRef(rawRequest.impactAssessment, '$.impactAssessment');

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey,
    approvalBindingId,
    policyRevisionId,
    sourceContext,
    reason,
    conversionOrder,
    closedResolutionId,
    impactAssessment,
  };
}

/* -------------------------------------------------------------------------- */
/* response contract                                                           */
/* -------------------------------------------------------------------------- */

export interface ReopenOrderResult {
  conversionOrderId: string;
  subcontractOrderId: string;
  rootVersion: string;
  state: ConversionOrderState;
  resolutionId: string;
  batchId: string | null;
  inputIds: string[];
  outputIds: string[];
  attributionIds: string[];
  lossIds: string[];
  subcontractReceiptIds: string[];
  sourceAllocationIds: string[];
  inventoryTxnIds: string[];
  reconciliationArchive: Record<string, unknown>;
  qualificationGranted: false;
  financialPaymentRequested: false;
  externalActuationRequested: false;
}

export interface ReopenOrderResponse {
  schemaVersion: SchemaVersion;
  receiptId: string;
  snapshotId: string;
  completedAt: string;
  replayed: false;
  result: ReopenOrderResult;
}

/* -------------------------------------------------------------------------- */
/* repo                                                                        */
/* -------------------------------------------------------------------------- */

export interface ReopenOrderRecord {
  idempotencyKey: string;
  fingerprint: string;
  response: ReopenOrderResponse;
}

export interface ReopenOrderRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<ReopenOrderRecord | undefined>;
  save(record: ReopenOrderRecord): Promise<void>;
  count(): Promise<number>;
}

function cloneResponse(response: ReopenOrderResponse): ReopenOrderResponse {
  return JSON.parse(JSON.stringify(response)) as ReopenOrderResponse;
}

export function createInMemoryReopenOrderRepo(): ReopenOrderRepo {
  const store = new Map<string, ReopenOrderRecord>();

  return {
    async findByIdempotencyKey(idempotencyKey: string): Promise<ReopenOrderRecord | undefined> {
      const record = store.get(idempotencyKey);
      if (record === undefined) return undefined;
      return {
        idempotencyKey: record.idempotencyKey,
        fingerprint: record.fingerprint,
        response: cloneResponse(record.response),
      };
    },
    async save(record: ReopenOrderRecord): Promise<void> {
      store.set(record.idempotencyKey, {
        idempotencyKey: record.idempotencyKey,
        fingerprint: record.fingerprint,
        response: cloneResponse(record.response),
      });
    },
    async count(): Promise<number> {
      return store.size;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* service + handler                                                           */
/* -------------------------------------------------------------------------- */

export interface ReopenOrderHandlerDeps {
  repo: ReopenOrderRepo;
  clock?: () => Date;
  newId?: () => string;
}

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface HandlerSuccess<T> {
  ok: true;
  value: T;
}

export interface HandlerFailure {
  ok: false;
  error: HandlerError;
}

export type HandlerResult<T> = HandlerSuccess<T> | HandlerFailure;

function fingerprintOf(request: ReopenOrderRequest): string {
  return createHash('sha256').update(canonicalize(request)).digest('hex');
}

function buildResponse(
  deps: ReopenOrderHandlerDeps,
  request: ReopenOrderRequest,
): ReopenOrderResponse {
  const newId: () => string = deps.newId ?? randomUUID;
  const now: Date = deps.clock ? deps.clock() : new Date();
  const observed = request.conversionOrder;
  const conversionOrderId = observed.conversionOrderId;

  const subcontractOrderId =
    observed.subcontractOrderId ?? deriveUuid(`subcontract-order:${conversionOrderId}`);
  const rootVersion = observed.rootVersion ?? DEFAULT_ROOT_VERSION;
  const resolutionId = observed.resolutionId ?? request.closedResolutionId;
  const batchId = observed.batchId ?? null;
  const reconciliationArchive: Record<string, unknown> =
    observed.reconciliationArchive ?? {
      documentId: deriveUuid(`reconciliation-archive:${conversionOrderId}`),
      kind: 'reconciliation-archive',
    };

  return {
    schemaVersion: SCHEMA_VERSION,
    receiptId: newId(),
    snapshotId: newId(),
    completedAt: now.toISOString(),
    replayed: false,
    result: {
      conversionOrderId,
      subcontractOrderId,
      rootVersion,
      state: 'open',
      resolutionId,
      batchId,
      inputIds: [...observed.inputIds],
      outputIds: [...observed.outputIds],
      attributionIds: [...observed.attributionIds],
      lossIds: [...observed.lossIds],
      subcontractReceiptIds: [...observed.subcontractReceiptIds],
      sourceAllocationIds: [...observed.sourceAllocationIds],
      inventoryTxnIds: [...observed.inventoryTxnIds],
      reconciliationArchive,
      qualificationGranted: false,
      financialPaymentRequested: false,
      externalActuationRequested: false,
    },
  };
}

export async function reopenOrder(
  deps: ReopenOrderHandlerDeps,
  rawRequest: unknown,
): Promise<HandlerResult<ReopenOrderResponse>> {
  let request: ReopenOrderRequest;
  try {
    request = parseRequest(rawRequest);
  } catch (error) {
    if (error instanceof ReopenOrderValidationError) {
      return {
        ok: false,
        error: {
          code: ERROR_CODES.invalidRequest,
          message: error.message,
          details: { path: error.path },
        },
      };
    }
    throw error;
  }

  const fingerprint = fingerprintOf(request);

  try {
    const existing = await deps.repo.findByIdempotencyKey(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.idempotencyConflict,
            message: `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
            details: { idempotencyKey: request.idempotencyKey },
          },
        };
      }
      return { ok: true, value: cloneResponse(existing.response) };
    }

    const response = buildResponse(deps, request);
    await deps.repo.save({
      idempotencyKey: request.idempotencyKey,
      fingerprint,
      response: cloneResponse(response),
    });

    const stored = await deps.repo.findByIdempotencyKey(request.idempotencyKey);
    if (stored !== undefined && stored.fingerprint !== fingerprint) {
      return {
        ok: false,
        error: {
          code: ERROR_CODES.idempotencyConflict,
          message: `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
          details: { idempotencyKey: request.idempotencyKey },
        },
      };
    }

    return { ok: true, value: response };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unexpected repository failure';
    return {
      ok: false,
      error: { code: ERROR_CODES.internal, message },
    };
  }
}

export default reopenOrder;
