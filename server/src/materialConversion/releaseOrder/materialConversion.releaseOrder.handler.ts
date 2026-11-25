/**
 * API: materialConversion.releaseOrder
 * Module: M-materialConversion / domain: materialConversion
 *
 * Explicit layering inside this file:
 *  - handler : input validation (schema mirror) + orchestration
 *  - service : business rules + idempotency / replay handling
 *  - repo    : persistence port with in-memory implementation
 *
 * Contract is frozen (read-only):
 *  cloud/contracts/schemas/materialConversion.releaseOrder.{request,response}.schema.json
 */
import { randomUUID } from 'node:crypto';

export const MATERIAL_CONVERSION_SCHEMA_VERSION = 'u21-material-conversion.design.1' as const;
export type MaterialConversionSchemaVersion = typeof MATERIAL_CONVERSION_SCHEMA_VERSION;

/* ------------------------------------------------------------------ types */

export interface ReleaseOrderRequest {
  readonly schemaVersion: MaterialConversionSchemaVersion;
  readonly idempotencyKey: string;
  readonly approvalBindingId: string;
  readonly policyRevisionId: string;
  readonly sourceContext: Record<string, unknown>;
  readonly reason: string;
  readonly draft: Record<string, unknown>;
  readonly draftRevisionId: string;
  readonly contentDigest: string;
  readonly validationReportId: string;
  readonly dependencySnapshotId: string;
  readonly legalEntityId: string;
  readonly siteId: string;
  readonly supplierId: string;
  readonly orderNo: string;
  readonly balanceUomId: string;
  readonly plannedInputQuantity: string;
  readonly dueOn: string;
  readonly terms: Record<string, unknown>;
}

export interface ReleaseOrderResult {
  readonly conversionOrderId: string;
  readonly subcontractOrderId: string;
  readonly rootVersion: string;
  readonly state: 'open' | 'closed';
  readonly resolutionId: string;
  readonly batchId: string | null;
  readonly inputIds: string[];
  readonly outputIds: string[];
  readonly attributionIds: string[];
  readonly lossIds: string[];
  readonly subcontractReceiptIds: string[];
  readonly sourceAllocationIds: string[];
  readonly inventoryTxnIds: string[];
  readonly reconciliationArchive: Record<string, unknown>;
  readonly qualificationGranted: false;
  readonly financialPaymentRequested: false;
  readonly externalActuationRequested: false;
}

export interface ReleaseOrderResponse {
  readonly schemaVersion: MaterialConversionSchemaVersion;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: ReleaseOrderResult;
}

/* ------------------------------------------------------------------ errors */

export type ReleaseOrderErrorCode = 'INVALID_INPUT' | 'IDEMPOTENCY_CONFLICT';

export class ReleaseOrderError extends Error {
  readonly code: ReleaseOrderErrorCode;
  readonly status: number;
  readonly details: readonly string[];

  constructor(code: ReleaseOrderErrorCode, status: number, details: readonly string[]) {
    super(`${code}: ${details.join('; ')}`);
    this.name = 'ReleaseOrderError';
    this.code = code;
    this.status = status;
    this.details = [...details];
  }
}

/* -------------------------------------------------------------- validation */

const REQUIRED_FIELDS = [
  'schemaVersion',
  'idempotencyKey',
  'approvalBindingId',
  'policyRevisionId',
  'sourceContext',
  'reason',
  'draft',
  'draftRevisionId',
  'contentDigest',
  'validationReportId',
  'dependencySnapshotId',
  'legalEntityId',
  'siteId',
  'supplierId',
  'orderNo',
  'balanceUomId',
  'plannedInputQuantity',
  'dueOn',
  'terms',
] as const;

const ALLOWED_FIELDS: ReadonlySet<string> = new Set<string>(REQUIRED_FIELDS);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTENT_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const QUANTITY_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_QUANTITY_PATTERN = /^0(?:\.0+)?$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  source: Record<string, unknown>,
  key: string,
  minLength: number,
  maxLength: number,
  details: string[],
): string {
  const value = source[key];
  if (value === undefined) return '';
  if (typeof value !== 'string') {
    details.push(`${key} must be a string`);
    return '';
  }
  if (value.length < minLength || value.length > maxLength) {
    details.push(`${key} length must be between ${minLength} and ${maxLength}`);
    return value;
  }
  return value;
}

function readUuid(source: Record<string, unknown>, key: string, details: string[]): string {
  const value = source[key];
  if (value === undefined) return '';
  if (typeof value !== 'string') {
    details.push(`${key} must be a UUID string`);
    return '';
  }
  if (!UUID_PATTERN.test(value)) {
    details.push(`${key} must be a UUID string`);
  }
  return value;
}

function readContentDigest(source: Record<string, unknown>, key: string, details: string[]): string {
  const value = source[key];
  if (value === undefined) return '';
  if (typeof value !== 'string') {
    details.push(`${key} must be a string`);
    return '';
  }
  if (!CONTENT_DIGEST_PATTERN.test(value)) {
    details.push(`${key} must be 64 lowercase hex characters`);
  }
  return value;
}

function readQuantity(source: Record<string, unknown>, key: string, details: string[]): string {
  const value = source[key];
  if (value === undefined) return '';
  if (typeof value !== 'string') {
    details.push(`${key} must be a decimal string`);
    return '';
  }
  if (!QUANTITY_PATTERN.test(value)) {
    details.push(`${key} must be a decimal with at most 14 integer and 6 fraction digits`);
    return value;
  }
  if (ZERO_QUANTITY_PATTERN.test(value)) {
    details.push(`${key} must be greater than zero`);
    return value;
  }
  return value;
}

function readDate(source: Record<string, unknown>, key: string, details: string[]): string {
  const value = source[key];
  if (value === undefined) return '';
  if (typeof value !== 'string') {
    details.push(`${key} must be a date string`);
    return '';
  }
  if (!DATE_PATTERN.test(value) || !isCalendarDate(value)) {
    details.push(`${key} must be a valid calendar date (YYYY-MM-DD)`);
  }
  return value;
}

function isCalendarDate(value: string): boolean {
  const parts = value.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function readObject(
  source: Record<string, unknown>,
  key: string,
  details: string[],
): Record<string, unknown> {
  const value = source[key];
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    details.push(`${key} must be an object`);
    return {};
  }
  return value;
}

/**
 * Validates an untrusted payload against the frozen request schema and returns
 * a strongly typed request. Throws `ReleaseOrderError('INVALID_INPUT', 400)`.
 */
export function validateReleaseOrderRequest(raw: unknown): ReleaseOrderRequest {
  if (!isPlainObject(raw)) {
    throw new ReleaseOrderError('INVALID_INPUT', 400, ['request body must be a JSON object']);
  }

  const details: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FIELDS.has(key)) {
      details.push(`unexpected field: ${key}`);
    }
  }
  for (const key of REQUIRED_FIELDS) {
    if (raw[key] === undefined) {
      details.push(`missing required field: ${key}`);
    }
  }

  const schemaVersion = raw.schemaVersion;
  if (schemaVersion !== undefined && schemaVersion !== MATERIAL_CONVERSION_SCHEMA_VERSION) {
    details.push(`schemaVersion must equal ${MATERIAL_CONVERSION_SCHEMA_VERSION}`);
  }

  const idempotencyKey = readString(raw, 'idempotencyKey', 1, 128, details);
  const reason = readString(raw, 'reason', 1, 2000, details);
  const orderNo = readString(raw, 'orderNo', 1, 64, details);
  const contentDigest = readContentDigest(raw, 'contentDigest', details);
  const plannedInputQuantity = readQuantity(raw, 'plannedInputQuantity', details);
  const dueOn = readDate(raw, 'dueOn', details);

  const approvalBindingId = readUuid(raw, 'approvalBindingId', details);
  const policyRevisionId = readUuid(raw, 'policyRevisionId', details);
  const draftRevisionId = readUuid(raw, 'draftRevisionId', details);
  const validationReportId = readUuid(raw, 'validationReportId', details);
  const dependencySnapshotId = readUuid(raw, 'dependencySnapshotId', details);
  const legalEntityId = readUuid(raw, 'legalEntityId', details);
  const siteId = readUuid(raw, 'siteId', details);
  const supplierId = readUuid(raw, 'supplierId', details);
  const balanceUomId = readUuid(raw, 'balanceUomId', details);

  const sourceContext = readObject(raw, 'sourceContext', details);
  const draft = readObject(raw, 'draft', details);
  const terms = readObject(raw, 'terms', details);

  if (details.length > 0) {
    throw new ReleaseOrderError('INVALID_INPUT', 400, details);
  }

  return {
    schemaVersion: MATERIAL_CONVERSION_SCHEMA_VERSION,
    idempotencyKey,
    approvalBindingId,
    policyRevisionId,
    sourceContext,
    reason,
    draft,
    draftRevisionId,
    contentDigest,
    validationReportId,
    dependencySnapshotId,
    legalEntityId,
    siteId,
    supplierId,
    orderNo,
    balanceUomId,
    plannedInputQuantity,
    dueOn,
    terms,
  };
}

/* -------------------------------------------------------------- repo layer */

export interface StoredRelease {
  readonly contentDigest: string;
  readonly response: ReleaseOrderResponse;
}

export interface ReleaseOrderRepo {
  find(idempotencyKey: string): StoredRelease | undefined;
  save(idempotencyKey: string, stored: StoredRelease): void;
  size(): number;
}

export function createInMemoryReleaseOrderRepo(): ReleaseOrderRepo {
  const store = new Map<string, StoredRelease>();
  return {
    find: (idempotencyKey: string) => store.get(idempotencyKey),
    save: (idempotencyKey: string, stored: StoredRelease) => {
      store.set(idempotencyKey, stored);
    },
    size: () => store.size,
  };
}

/* ----------------------------------------------------------- service layer */

export interface ReleaseOrderDeps {
  readonly repo: ReleaseOrderRepo;
  readonly now: () => Date;
  readonly newId: () => string;
}

function buildResponse(deps: ReleaseOrderDeps): ReleaseOrderResponse {
  return {
    schemaVersion: MATERIAL_CONVERSION_SCHEMA_VERSION,
    receiptId: deps.newId(),
    snapshotId: deps.newId(),
    completedAt: deps.now().toISOString(),
    replayed: false,
    result: {
      conversionOrderId: deps.newId(),
      subcontractOrderId: deps.newId(),
      rootVersion: '1',
      state: 'open',
      resolutionId: deps.newId(),
      batchId: null,
      inputIds: [deps.newId()],
      outputIds: [deps.newId()],
      attributionIds: [],
      lossIds: [],
      subcontractReceiptIds: [],
      sourceAllocationIds: [deps.newId()],
      inventoryTxnIds: [deps.newId()],
      reconciliationArchive: {
        id: deps.newId(),
        kind: 'conversion.reconciliation-archive',
        revision: '1',
      },
      qualificationGranted: false,
      financialPaymentRequested: false,
      externalActuationRequested: false,
    },
  };
}

/**
 * Business rules: an idempotency key is bound to exactly one content digest.
 *  - same key + same digest   -> identical stored response (idempotent replay)
 *  - same key + other digest  -> ReleaseOrderError('IDEMPOTENCY_CONFLICT', 409)
 */
export function releaseOrderService(
  request: ReleaseOrderRequest,
  deps: ReleaseOrderDeps,
): ReleaseOrderResponse {
  const existing = deps.repo.find(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.contentDigest !== request.contentDigest) {
      throw new ReleaseOrderError('IDEMPOTENCY_CONFLICT', 409, [
        `idempotencyKey ${request.idempotencyKey} was already used with a different contentDigest`,
      ]);
    }
    return existing.response;
  }

  const response = buildResponse(deps);
  deps.repo.save(request.idempotencyKey, {
    contentDigest: request.contentDigest,
    response,
  });
  return response;
}

/* ----------------------------------------------------------- handler layer */

export type ReleaseOrderHandler = (raw: unknown) => ReleaseOrderResponse;

export function createReleaseOrderHandler(overrides: Partial<ReleaseOrderDeps> = {}): ReleaseOrderHandler {
  const deps: ReleaseOrderDeps = {
    repo: overrides.repo ?? createInMemoryReleaseOrderRepo(),
    now: overrides.now ?? (() => new Date()),
    newId: overrides.newId ?? (() => randomUUID()),
  };

  return (raw: unknown): ReleaseOrderResponse => {
    const request = validateReleaseOrderRequest(raw);
    return releaseOrderService(request, deps);
  };
}

/** Default process-wide handler (in-memory idempotency store). */
export const releaseOrderHandler: ReleaseOrderHandler = createReleaseOrderHandler();
