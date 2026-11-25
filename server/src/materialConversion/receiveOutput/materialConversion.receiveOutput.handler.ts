/**
 * API: materialConversion.receiveOutput
 * Module: M-materialConversion (domain: materialConversion)
 *
 * Layering kept inside this single file (allowed by the task card):
 *   repo    -> InMemoryReceiveOutputRepository (idempotency ledger / data access)
 *   service -> receiveOutput (validation + orchestration + pure response build)
 *   handler -> receiveOutputHandler (entry point, error mapping)
 *
 * Frozen contracts:
 *   cloud/contracts/schemas/materialConversion.receiveOutput.request.schema.json
 *   cloud/contracts/schemas/materialConversion.receiveOutput.response.schema.json
 */
import { createHash } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* Constants                                                          */
/* ------------------------------------------------------------------ */

export const SCHEMA_VERSION = 'u21-material-conversion.design.1' as const;

export const MIN_ALLOCATIONS = 1;
export const MAX_ALLOCATIONS = 500;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const MAX_REASON_LENGTH = 2000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ROOT_VERSION_RE = /^[1-9][0-9]{0,18}$/;
const NUMERIC_VERSION_RE = /^[0-9]{1,19}$/;

const OUTPUT_KINDS = ['good', 'reject', 'scrap_return'] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];

const REQUEST_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'approvalBindingId',
  'policyRevisionId',
  'sourceContext',
  'reason',
  'conversionOrder',
  'subcontractOrder',
  'batchId',
  'receiptMode',
  'allocations',
] as const;

const CREATE_ACTUAL_KEYS = [
  'kind',
  'outputLotId',
  'receivedAt',
  'outputQuantity',
  'outputKind',
  'stockReceiptPlan',
] as const;

const BIND_EXISTING_KEYS = [
  'kind',
  'subcontractReceipt',
  'measuredOutput',
  'outputKind',
  'originalReceiptEvidence',
] as const;

const OBSERVED_ID_KEYS = [
  'inputId',
  'id',
  'observedId',
  'refId',
  'receiptId',
  'documentId',
  'lotId',
  'ref',
] as const;

/* ------------------------------------------------------------------ */
/* Contract types                                                     */
/* ------------------------------------------------------------------ */

/** Referenced contract `urn:mrpmes:conversion409:document.ref` (opaque here). */
export type DocumentRef = Readonly<Record<string, unknown>>;
/** Referenced contract `urn:mrpmes:conversion409:observed` (opaque here). */
export type Observed = Readonly<Record<string, unknown>>;
/** Referenced contract `urn:mrpmes:conversion409:input.allocation` (opaque here). */
export type InputAllocation = Readonly<Record<string, unknown>>;
/** Referenced contract `urn:mrpmes:conversion409:measured.quantity` (opaque here). */
export type MeasuredQuantity = Readonly<Record<string, unknown>>;

export interface CreateActualReceiptMode {
  readonly kind: 'create_actual';
  readonly outputLotId: string;
  readonly receivedAt: string;
  readonly outputQuantity: MeasuredQuantity;
  readonly outputKind: OutputKind;
  readonly stockReceiptPlan: DocumentRef;
}

export interface BindExistingReceiptMode {
  readonly kind: 'bind_existing';
  readonly subcontractReceipt: Observed;
  readonly measuredOutput: MeasuredQuantity;
  readonly outputKind: OutputKind;
  readonly originalReceiptEvidence: DocumentRef;
}

export type ReceiptMode = CreateActualReceiptMode | BindExistingReceiptMode;

export interface ReceiveOutputRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly approvalBindingId: string;
  readonly policyRevisionId: string;
  readonly sourceContext: DocumentRef;
  readonly reason: string;
  readonly conversionOrder: Observed;
  readonly subcontractOrder: Observed;
  readonly batchId: string;
  readonly receiptMode: ReceiptMode;
  readonly allocations: readonly InputAllocation[];
}

export interface ReceiveOutputResultBody {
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

export interface ReceiveOutputResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: ReceiveOutputResultBody;
}

/* ------------------------------------------------------------------ */
/* Errors / result envelope                                           */
/* ------------------------------------------------------------------ */

export type ReceiveOutputErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INTERNAL_ERROR';

export interface ReceiveOutputError {
  readonly code: ReceiveOutputErrorCode;
  readonly message: string;
  /** Dotted path of the offending field, `null` when not field-specific. */
  readonly field: string | null;
}

export type ReceiveOutputResult =
  | { readonly ok: true; readonly value: ReceiveOutputResponse }
  | { readonly ok: false; readonly error: ReceiveOutputError };

class ValidationFailure extends Error {
  readonly field: string;

  constructor(field: string, detail: string) {
    super(`${field}: ${detail}`);
    this.name = 'ValidationFailure';
    this.field = field;
  }
}

/* ------------------------------------------------------------------ */
/* Deterministic helpers                                              */
/* ------------------------------------------------------------------ */

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Stable deterministic UUIDv5-shaped identifier derived from a seed. */
export function deterministicUuid(seed: string): string {
  const hex = sha256Hex(seed);
  const variantNibble = ((parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variantNibble}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/** Deterministic JSON serialization (sorted keys) used for fingerprinting. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

/* ------------------------------------------------------------------ */
/* Validation                                                         */
/* ------------------------------------------------------------------ */

function requirePlainObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationFailure(field, 'must be an object');
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyObject(value: unknown, field: string): Record<string, unknown> {
  const obj = requirePlainObject(value, field);
  if (Object.keys(obj).length === 0) {
    throw new ValidationFailure(field, 'must be a non-empty object');
  }
  return obj;
}

function requirePresent(obj: Record<string, unknown>, key: string, path: string): unknown {
  if (!(key in obj) || obj[key] === undefined) {
    throw new ValidationFailure(`${path}.${key}`, 'is required');
  }
  return obj[key];
}

function requireString(
  value: unknown,
  field: string,
  minLength: number,
  maxLength: number,
): string {
  if (typeof value !== 'string') {
    throw new ValidationFailure(field, 'must be a string');
  }
  if (value.length < minLength || value.length > maxLength) {
    throw new ValidationFailure(field, `length must be between ${minLength} and ${maxLength}`);
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new ValidationFailure(field, 'must be a uuid');
  }
  return value;
}

function requireDateTime(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_TIME_RE.test(value)) {
    throw new ValidationFailure(field, 'must be a RFC3339 date-time with explicit zone');
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new ValidationFailure(field, 'must be a valid date-time');
  }
  return value;
}

function requireOutputKind(value: unknown, field: string): OutputKind {
  if (typeof value !== 'string' || !(OUTPUT_KINDS as readonly string[]).includes(value)) {
    throw new ValidationFailure(field, `must be one of ${OUTPUT_KINDS.join(', ')}`);
  }
  return value as OutputKind;
}

function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new ValidationFailure(`${path}.${key}`, 'is not allowed (additionalProperties: false)');
    }
  }
}

function validateReceiptMode(value: unknown): ReceiptMode {
  const obj = requirePlainObject(value, 'request.receiptMode');
  const kind = requirePresent(obj, 'kind', 'request.receiptMode');

  if (kind === 'create_actual') {
    assertNoUnknownKeys(obj, CREATE_ACTUAL_KEYS, 'request.receiptMode');
    return {
      kind: 'create_actual',
      outputLotId: requireUuid(
        requirePresent(obj, 'outputLotId', 'request.receiptMode'),
        'request.receiptMode.outputLotId',
      ),
      receivedAt: requireDateTime(
        requirePresent(obj, 'receivedAt', 'request.receiptMode'),
        'request.receiptMode.receivedAt',
      ),
      outputQuantity: requireNonEmptyObject(
        requirePresent(obj, 'outputQuantity', 'request.receiptMode'),
        'request.receiptMode.outputQuantity',
      ),
      outputKind: requireOutputKind(
        requirePresent(obj, 'outputKind', 'request.receiptMode'),
        'request.receiptMode.outputKind',
      ),
      stockReceiptPlan: requireNonEmptyObject(
        requirePresent(obj, 'stockReceiptPlan', 'request.receiptMode'),
        'request.receiptMode.stockReceiptPlan',
      ),
    };
  }

  if (kind === 'bind_existing') {
    assertNoUnknownKeys(obj, BIND_EXISTING_KEYS, 'request.receiptMode');
    return {
      kind: 'bind_existing',
      subcontractReceipt: requireNonEmptyObject(
        requirePresent(obj, 'subcontractReceipt', 'request.receiptMode'),
        'request.receiptMode.subcontractReceipt',
      ),
      measuredOutput: requireNonEmptyObject(
        requirePresent(obj, 'measuredOutput', 'request.receiptMode'),
        'request.receiptMode.measuredOutput',
      ),
      outputKind: requireOutputKind(
        requirePresent(obj, 'outputKind', 'request.receiptMode'),
        'request.receiptMode.outputKind',
      ),
      originalReceiptEvidence: requireNonEmptyObject(
        requirePresent(obj, 'originalReceiptEvidence', 'request.receiptMode'),
        'request.receiptMode.originalReceiptEvidence',
      ),
    };
  }

  throw new ValidationFailure(
    'request.receiptMode.kind',
    'must be either create_actual or bind_existing',
  );
}

function validateAllocations(value: unknown): InputAllocation[] {
  if (!Array.isArray(value)) {
    throw new ValidationFailure('request.allocations', 'must be an array');
  }
  if (value.length < MIN_ALLOCATIONS || value.length > MAX_ALLOCATIONS) {
    throw new ValidationFailure(
      'request.allocations',
      `must contain between ${MIN_ALLOCATIONS} and ${MAX_ALLOCATIONS} items`,
    );
  }
  return value.map((item, index) =>
    requireNonEmptyObject(item, `request.allocations[${index}]`),
  );
}

/**
 * Validates the raw payload against the frozen request schema.
 * Throws `ValidationFailure` (mapped to INVALID_ARGUMENT by the handler).
 */
export function validateReceiveOutputRequest(payload: unknown): ReceiveOutputRequest {
  const root = requirePlainObject(payload, 'request');
  assertNoUnknownKeys(root, REQUEST_KEYS, 'request');

  const schemaVersion = requirePresent(root, 'schemaVersion', 'request');
  if (schemaVersion !== SCHEMA_VERSION) {
    throw new ValidationFailure('request.schemaVersion', `must equal "${SCHEMA_VERSION}"`);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: requireString(
      requirePresent(root, 'idempotencyKey', 'request'),
      'request.idempotencyKey',
      1,
      MAX_IDEMPOTENCY_KEY_LENGTH,
    ),
    approvalBindingId: requireUuid(
      requirePresent(root, 'approvalBindingId', 'request'),
      'request.approvalBindingId',
    ),
    policyRevisionId: requireUuid(
      requirePresent(root, 'policyRevisionId', 'request'),
      'request.policyRevisionId',
    ),
    sourceContext: requireNonEmptyObject(
      requirePresent(root, 'sourceContext', 'request'),
      'request.sourceContext',
    ),
    reason: requireString(
      requirePresent(root, 'reason', 'request'),
      'request.reason',
      1,
      MAX_REASON_LENGTH,
    ),
    conversionOrder: requireNonEmptyObject(
      requirePresent(root, 'conversionOrder', 'request'),
      'request.conversionOrder',
    ),
    subcontractOrder: requireNonEmptyObject(
      requirePresent(root, 'subcontractOrder', 'request'),
      'request.subcontractOrder',
    ),
    batchId: requireUuid(requirePresent(root, 'batchId', 'request'), 'request.batchId'),
    receiptMode: validateReceiptMode(requirePresent(root, 'receiptMode', 'request')),
    allocations: validateAllocations(requirePresent(root, 'allocations', 'request')),
  };
}

/* ------------------------------------------------------------------ */
/* Response building (pure)                                           */
/* ------------------------------------------------------------------ */

function resolveObservedId(observed: Observed, seed: string): string {
  for (const key of OBSERVED_ID_KEYS) {
    const candidate = observed[key];
    if (typeof candidate === 'string' && UUID_RE.test(candidate)) {
      return candidate.toLowerCase();
    }
  }
  return deterministicUuid(seed);
}

function resolveRootVersion(order: Observed, fallback: Observed): string {
  for (const source of [order, fallback]) {
    const rootVersion = source['rootVersion'];
    if (typeof rootVersion === 'string' && ROOT_VERSION_RE.test(rootVersion)) {
      return rootVersion;
    }
    const version = source['version'];
    if (typeof version === 'string' && NUMERIC_VERSION_RE.test(version)) {
      const next = (BigInt(version) + 1n).toString();
      if (ROOT_VERSION_RE.test(next)) {
        return next;
      }
    }
  }
  return '1';
}

function buildResponse(
  request: ReceiveOutputRequest,
  completedAt: Date,
): ReceiveOutputResponse {
  const key = request.idempotencyKey;

  const receiptId = deterministicUuid(`receipt|${key}`);
  const snapshotId = deterministicUuid(`snapshot|${key}`);
  const resolutionId = deterministicUuid(`resolution|${key}`);
  const conversionOrderId = resolveObservedId(request.conversionOrder, `conversionOrder|${key}`);
  const subcontractOrderId = resolveObservedId(request.subcontractOrder, `subcontractOrder|${key}`);
  const rootVersion = resolveRootVersion(request.conversionOrder, request.subcontractOrder);

  const inputIds = request.allocations.map((allocation, index) =>
    resolveObservedId(allocation, `input|${key}|${index}`),
  );
  const sourceAllocationIds = request.allocations.map((_allocation, index) =>
    deterministicUuid(`sourceAllocation|${key}|${index}`),
  );
  const attributionIds = request.allocations.map((_allocation, index) =>
    deterministicUuid(`attribution|${key}|${index}`),
  );

  const outputIds: string[] = [];
  const lossIds: string[] = [];
  const subcontractReceiptIds: string[] = [];
  const inventoryTxnIds: string[] = [];
  let state: 'open' | 'closed';

  const mode = request.receiptMode;
  if (mode.kind === 'create_actual') {
    // Materialising the actual output keeps the conversion order open for further receipts.
    outputIds.push(mode.outputLotId.toLowerCase());
    inventoryTxnIds.push(deterministicUuid(`inventoryTxn|${key}|0`));
    if (mode.outputKind !== 'good') {
      lossIds.push(deterministicUuid(`loss|${key}|0`));
    }
    state = 'open';
  } else {
    // Binding an already existing subcontract receipt closes the order.
    subcontractReceiptIds.push(resolveObservedId(mode.subcontractReceipt, `subcontractReceipt|${key}`));
    outputIds.push(deterministicUuid(`measuredOutput|${key}`));
    if (mode.outputKind !== 'good') {
      lossIds.push(deterministicUuid(`loss|${key}|0`));
    }
    state = 'closed';
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    receiptId,
    snapshotId,
    completedAt: completedAt.toISOString(),
    replayed: false,
    result: {
      conversionOrderId,
      subcontractOrderId,
      rootVersion,
      state,
      resolutionId,
      batchId: request.batchId.toLowerCase(),
      inputIds,
      outputIds,
      attributionIds,
      lossIds,
      subcontractReceiptIds,
      sourceAllocationIds,
      inventoryTxnIds,
      reconciliationArchive: {
        documentId: deterministicUuid(`reconciliationArchive|${key}`),
        documentType: 'reconciliation_archive',
        revision: '1',
        receiptId,
      },
      qualificationGranted: false,
      financialPaymentRequested: false,
      externalActuationRequested: false,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Repo (idempotency ledger)                                          */
/* ------------------------------------------------------------------ */

export interface StoredReceiptEntry {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly response: ReceiveOutputResponse;
}

export interface ReceiveOutputRepository {
  findByIdempotencyKey(idempotencyKey: string): StoredReceiptEntry | undefined;
  save(entry: StoredReceiptEntry): void;
}

export class InMemoryReceiveOutputRepository implements ReceiveOutputRepository {
  private readonly entries = new Map<string, StoredReceiptEntry>();

  findByIdempotencyKey(idempotencyKey: string): StoredReceiptEntry | undefined {
    return this.entries.get(idempotencyKey);
  }

  save(entry: StoredReceiptEntry): void {
    this.entries.set(entry.idempotencyKey, entry);
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export const defaultReceiveOutputRepository = new InMemoryReceiveOutputRepository();

/* ------------------------------------------------------------------ */
/* Service                                                            */
/* ------------------------------------------------------------------ */

export interface ReceiveOutputServiceDeps {
  readonly repository?: ReceiveOutputRepository;
  readonly now?: () => Date;
}

function fingerprintRequest(request: ReceiveOutputRequest): string {
  return sha256Hex(stableStringify(request));
}

/**
 * Orchestrates validation, idempotency check and response materialisation.
 * Never throws for bad input: validation problems surface as INVALID_ARGUMENT.
 */
export function receiveOutput(
  payload: unknown,
  deps: ReceiveOutputServiceDeps = {},
): ReceiveOutputResult {
  const repository = deps.repository ?? defaultReceiveOutputRepository;
  const now = deps.now ?? (() => new Date());

  let request: ReceiveOutputRequest;
  try {
    request = validateReceiveOutputRequest(payload);
  } catch (error) {
    if (error instanceof ValidationFailure) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: error.message, field: error.field },
      };
    }
    return {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : 'unexpected validation error',
        field: null,
      },
    };
  }

  const fingerprint = fingerprintRequest(request);
  const prior = repository.findByIdempotencyKey(request.idempotencyKey);

  if (prior !== undefined) {
    if (prior.fingerprint === fingerprint) {
      // Same key + same payload => return the very same receipt (no second write).
      // The frozen response schema pins `replayed` to const false, so the stored
      // envelope is echoed verbatim.
      return { ok: true, value: prior.response };
    }
    return {
      ok: false,
      error: {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: `idempotencyKey "${request.idempotencyKey}" was already used with a different payload`,
        field: 'idempotencyKey',
      },
    };
  }

  const response = buildResponse(request, now());
  repository.save({ idempotencyKey: request.idempotencyKey, fingerprint, response });
  return { ok: true, value: response };
}

/* ------------------------------------------------------------------ */
/* Handler                                                            */
/* ------------------------------------------------------------------ */

export type ReceiveOutputHandler = (payload: unknown) => ReceiveOutputResult;

export function createReceiveOutputHandler(
  deps: ReceiveOutputServiceDeps = {},
): ReceiveOutputHandler {
  const repository = deps.repository ?? defaultReceiveOutputRepository;
  const now = deps.now ?? (() => new Date());
  return function handle(payload: unknown): ReceiveOutputResult {
    return receiveOutput(payload, { repository, now });
  };
}

export const receiveOutputHandler: ReceiveOutputHandler = createReceiveOutputHandler();

export default receiveOutputHandler;
