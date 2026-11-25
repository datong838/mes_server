import { randomUUID } from "node:crypto";

export const SCHEMA_VERSION = "u21-material-conversion.design.1" as const;

export type MaterialConversionErrorCode = "INVALID_ARGUMENT" | "IDEMPOTENCY_CONFLICT" | "INTERNAL_ERROR";

export class MaterialConversionError extends Error {
  readonly code: MaterialConversionErrorCode;
  readonly details: unknown;

  constructor(code: MaterialConversionErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "MaterialConversionError";
    this.code = code;
    this.details = details;
  }
}

export interface DocumentRef {
  readonly [key: string]: unknown;
}

export interface ReleaseUnprocessedInputAdjustment {
  readonly kind: "release_unprocessed_input";
  readonly originalInputId: string;
  readonly quantity: unknown;
  readonly physicalEvidence: DocumentRef;
}

export interface ReverseAttributionAdjustment {
  readonly kind: "reverse_attribution";
  readonly originalAttributionId: string;
  readonly nativeInputQuantity: string;
  readonly balanceInputQuantity: string;
  readonly balanceOutputQuantity: string;
  readonly approvedCorrection: DocumentRef;
}

export interface ReverseLossAdjustment {
  readonly kind: "reverse_loss";
  readonly originalLossId: string;
  readonly quantity: unknown;
  readonly approvedCorrection: DocumentRef;
}

export interface VoidBatchAdjustment {
  readonly kind: "void_batch";
  readonly actualReversalPlan: DocumentRef;
  readonly downstreamAbsence: DocumentRef;
}

export type Adjustment =
  | ReleaseUnprocessedInputAdjustment
  | ReverseAttributionAdjustment
  | ReverseLossAdjustment
  | VoidBatchAdjustment;

export interface AdjustFactsRequest {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly idempotencyKey: string;
  readonly approvalBindingId: string;
  readonly policyRevisionId: string;
  readonly sourceContext: DocumentRef;
  readonly reason: string;
  readonly conversionOrder: Record<string, unknown>;
  readonly batchId?: string | null;
  readonly adjustment: Adjustment;
}

export interface AdjustFactsResult {
  readonly conversionOrderId: string;
  readonly subcontractOrderId: string;
  readonly rootVersion: string;
  readonly state: "open" | "closed";
  readonly resolutionId: string;
  readonly batchId: string | null;
  readonly inputIds: string[];
  readonly outputIds: string[];
  readonly attributionIds: string[];
  readonly lossIds: string[];
  readonly subcontractReceiptIds: string[];
  readonly sourceAllocationIds: string[];
  readonly inventoryTxnIds: string[];
  readonly reconciliationArchive: DocumentRef;
  readonly qualificationGranted: false;
  readonly financialPaymentRequested: false;
  readonly externalActuationRequested: false;
}

export interface AdjustFactsResponse {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: AdjustFactsResult;
}

interface NormalizedConversionOrder {
  conversionOrderId: string;
  subcontractOrderId: string;
  rootVersion: string;
  state: "open" | "closed";
  batchId: string | null;
  inputIds: string[];
  outputIds: string[];
  attributionIds: string[];
  lossIds: string[];
  subcontractReceiptIds: string[];
  sourceAllocationIds: string[];
  inventoryTxnIds: string[];
}

interface NormalizedRequest {
  idempotencyKey: string;
  approvalBindingId: string;
  policyRevisionId: string;
  sourceContext: DocumentRef;
  reason: string;
  conversionOrder: NormalizedConversionOrder;
  batchId: string | null;
  adjustment: Adjustment;
  reconciliationArchive: DocumentRef;
}

interface StoredEntry {
  fingerprint: string;
  response: AdjustFactsResponse;
}

export interface AdjustFactsDeps {
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly store?: Map<string, StoredEntry>;
}

const TOP_LEVEL_KEYS = [
  "schemaVersion",
  "idempotencyKey",
  "approvalBindingId",
  "policyRevisionId",
  "sourceContext",
  "reason",
  "conversionOrder",
  "batchId",
  "adjustment",
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOT_VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_PATTERN = /^0(?:\.0+)?$/;

export function createAdjustFactsHandler(deps: AdjustFactsDeps = {}): (raw: unknown) => AdjustFactsResponse {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());
  const store = deps.store ?? new Map<string, StoredEntry>();

  return (raw: unknown): AdjustFactsResponse => {
    const request = parseAdjustFactsRequest(raw);
    const fingerprint = fingerprintOf(request);
    const existing = store.get(request.idempotencyKey);

    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        fail("IDEMPOTENCY_CONFLICT", "idempotencyKey was already used with a different payload", {
          idempotencyKey: request.idempotencyKey,
        });
      }
      return cloneResponse(existing.response);
    }

    const response = buildResponse(request, now(), newId);
    store.set(request.idempotencyKey, { fingerprint, response: cloneResponse(response) });
    return response;
  };
}

const defaultHandler = createAdjustFactsHandler();

export function adjustFacts(raw: unknown): AdjustFactsResponse {
  return defaultHandler(raw);
}

function parseAdjustFactsRequest(raw: unknown): NormalizedRequest {
  const obj = requireObject(raw, "request");
  assertAllowedKeys(obj, TOP_LEVEL_KEYS, "request");

  if (obj.schemaVersion !== SCHEMA_VERSION) {
    fail("INVALID_ARGUMENT", `request.schemaVersion must be exactly ${SCHEMA_VERSION}`, {
      path: "request.schemaVersion",
    });
  }

  const idempotencyKey = requireString(obj.idempotencyKey, "request.idempotencyKey", 1, 128);
  const approvalBindingId = requireUuid(obj.approvalBindingId, "request.approvalBindingId");
  const policyRevisionId = requireUuid(obj.policyRevisionId, "request.policyRevisionId");
  const sourceContext = requireDocumentRef(obj.sourceContext, "request.sourceContext");
  const reason = requireString(obj.reason, "request.reason", 1, 2000);
  const conversionOrder = parseConversionOrder(obj.conversionOrder);
  const batchId = optionalUuid(obj.batchId, "request.batchId");
  const adjustment = parseAdjustment(obj.adjustment);
  const reconciliationArchive = reconciliationArchiveFor(adjustment, sourceContext);

  return {
    idempotencyKey,
    approvalBindingId,
    policyRevisionId,
    sourceContext,
    reason,
    conversionOrder,
    batchId,
    adjustment,
    reconciliationArchive,
  };
}

function parseConversionOrder(value: unknown): NormalizedConversionOrder {
  const obj = requireObject(value, "request.conversionOrder");
  const conversionOrderId = requireUuid(
    obj.conversionOrderId ?? obj.id,
    "request.conversionOrder.conversionOrderId",
  );
  const subcontractOrderId = requireUuid(
    obj.subcontractOrderId ?? obj.subcontractId,
    "request.conversionOrder.subcontractOrderId",
  );
  const rootVersion = requirePattern(
    obj.rootVersion,
    ROOT_VERSION_PATTERN,
    "request.conversionOrder.rootVersion",
  );
  const state = obj.state;
  if (state !== "open" && state !== "closed") {
    fail("INVALID_ARGUMENT", "request.conversionOrder.state must be open or closed", {
      path: "request.conversionOrder.state",
    });
  }

  return {
    conversionOrderId,
    subcontractOrderId,
    rootVersion,
    state,
    batchId: optionalUuid(obj.batchId, "request.conversionOrder.batchId"),
    inputIds: readUuidArray(obj, "inputIds", "request.conversionOrder"),
    outputIds: readUuidArray(obj, "outputIds", "request.conversionOrder"),
    attributionIds: readUuidArray(obj, "attributionIds", "request.conversionOrder"),
    lossIds: readUuidArray(obj, "lossIds", "request.conversionOrder"),
    subcontractReceiptIds: readUuidArray(obj, "subcontractReceiptIds", "request.conversionOrder"),
    sourceAllocationIds: readUuidArray(obj, "sourceAllocationIds", "request.conversionOrder"),
    inventoryTxnIds: readUuidArray(obj, "inventoryTxnIds", "request.conversionOrder"),
  };
}

function parseAdjustment(value: unknown): Adjustment {
  const obj = requireObject(value, "request.adjustment");
  const kind = obj.kind;

  switch (kind) {
    case "release_unprocessed_input": {
      assertAllowedKeys(
        obj,
        ["kind", "originalInputId", "quantity", "physicalEvidence"],
        "request.adjustment",
      );
      return {
        kind,
        originalInputId: requireUuid(obj.originalInputId, "request.adjustment.originalInputId"),
        quantity: requireQuantity(obj.quantity, "request.adjustment.quantity"),
        physicalEvidence: requireDocumentRef(
          obj.physicalEvidence,
          "request.adjustment.physicalEvidence",
        ),
      };
    }
    case "reverse_attribution": {
      assertAllowedKeys(
        obj,
        [
          "kind",
          "originalAttributionId",
          "nativeInputQuantity",
          "balanceInputQuantity",
          "balanceOutputQuantity",
          "approvedCorrection",
        ],
        "request.adjustment",
      );
      return {
        kind,
        originalAttributionId: requireUuid(
          obj.originalAttributionId,
          "request.adjustment.originalAttributionId",
        ),
        nativeInputQuantity: requirePositiveDecimal(
          obj.nativeInputQuantity,
          "request.adjustment.nativeInputQuantity",
        ),
        balanceInputQuantity: requirePositiveDecimal(
          obj.balanceInputQuantity,
          "request.adjustment.balanceInputQuantity",
        ),
        balanceOutputQuantity: requirePositiveDecimal(
          obj.balanceOutputQuantity,
          "request.adjustment.balanceOutputQuantity",
        ),
        approvedCorrection: requireDocumentRef(
          obj.approvedCorrection,
          "request.adjustment.approvedCorrection",
        ),
      };
    }
    case "reverse_loss": {
      assertAllowedKeys(
        obj,
        ["kind", "originalLossId", "quantity", "approvedCorrection"],
        "request.adjustment",
      );
      return {
        kind,
        originalLossId: requireUuid(obj.originalLossId, "request.adjustment.originalLossId"),
        quantity: requireQuantity(obj.quantity, "request.adjustment.quantity"),
        approvedCorrection: requireDocumentRef(
          obj.approvedCorrection,
          "request.adjustment.approvedCorrection",
        ),
      };
    }
    case "void_batch": {
      assertAllowedKeys(
        obj,
        ["kind", "actualReversalPlan", "downstreamAbsence"],
        "request.adjustment",
      );
      return {
        kind,
        actualReversalPlan: requireDocumentRef(
          obj.actualReversalPlan,
          "request.adjustment.actualReversalPlan",
        ),
        downstreamAbsence: requireDocumentRef(
          obj.downstreamAbsence,
          "request.adjustment.downstreamAbsence",
        ),
      };
    }
    default:
      return fail("INVALID_ARGUMENT", "request.adjustment.kind is not supported", {
        path: "request.adjustment.kind",
        value: kind,
      });
  }
}

function reconciliationArchiveFor(adjustment: Adjustment, fallback: DocumentRef): DocumentRef {
  switch (adjustment.kind) {
    case "release_unprocessed_input":
      return adjustment.physicalEvidence;
    case "reverse_attribution":
      return adjustment.approvedCorrection;
    case "reverse_loss":
      return adjustment.approvedCorrection;
    case "void_batch":
      return adjustment.actualReversalPlan;
    default:
      return fallback;
  }
}

function buildResponse(
  request: NormalizedRequest,
  completedAt: Date,
  newId: () => string,
): AdjustFactsResponse {
  const order = request.conversionOrder;

  return {
    schemaVersion: SCHEMA_VERSION,
    receiptId: generatedUuid(newId, "receiptId"),
    snapshotId: generatedUuid(newId, "snapshotId"),
    completedAt: completedAt.toISOString(),
    replayed: false,
    result: {
      conversionOrderId: order.conversionOrderId,
      subcontractOrderId: order.subcontractOrderId,
      rootVersion: order.rootVersion,
      state: order.state,
      resolutionId: generatedUuid(newId, "resolutionId"),
      batchId: request.batchId ?? order.batchId,
      inputIds: order.inputIds,
      outputIds: order.outputIds,
      attributionIds: order.attributionIds,
      lossIds: order.lossIds,
      subcontractReceiptIds: order.subcontractReceiptIds,
      sourceAllocationIds: order.sourceAllocationIds,
      inventoryTxnIds: order.inventoryTxnIds,
      reconciliationArchive: request.reconciliationArchive,
      qualificationGranted: false,
      financialPaymentRequested: false,
      externalActuationRequested: false,
    },
  };
}

function fingerprintOf(request: NormalizedRequest): string {
  return JSON.stringify(canonicalize(request));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = canonicalize(value[key]);
    }
    return result;
  }
  return value;
}

function cloneResponse(response: AdjustFactsResponse): AdjustFactsResponse {
  return JSON.parse(JSON.stringify(response)) as AdjustFactsResponse;
}

function generatedUuid(newId: () => string, path: string): string {
  const value = newId();
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    fail("INTERNAL_ERROR", `${path} generator returned an invalid UUID`, { path });
  }
  return value;
}

function readUuidArray(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string[] {
  const value = obj[key];
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    fail("INVALID_ARGUMENT", `${path}.${key} must be an array`, { path: `${path}.${key}` });
  }
  if (value.length > 500) {
    fail("INVALID_ARGUMENT", `${path}.${key} must not exceed 500 items`, {
      path: `${path}.${key}`,
    });
  }
  return value.map((item, index) => requireUuid(item, `${path}.${key}[${index}]`));
}

function requireQuantity(value: unknown, path: string): unknown {
  if (typeof value === "string") {
    return requirePositiveDecimal(value, path);
  }
  if (isPlainObject(value)) {
    if (Object.keys(value).length === 0) {
      fail("INVALID_ARGUMENT", `${path} must not be an empty object`, { path });
    }
    const numeric = value.value ?? value.amount ?? value.quantity;
    if (typeof numeric === "string") {
      requirePositiveDecimal(numeric, `${path}.value`);
    } else if (typeof numeric === "number" && (!Number.isFinite(numeric) || numeric <= 0)) {
      fail("INVALID_ARGUMENT", `${path}.value must be a positive number`, { path: `${path}.value` });
    }
    return value;
  }
  return fail(
    "INVALID_ARGUMENT",
    `${path} must be a positive decimal string or a quantity object`,
    { path },
  );
}

function requirePositiveDecimal(value: unknown, path: string): string {
  if (typeof value !== "string" || !DECIMAL_PATTERN.test(value) || ZERO_PATTERN.test(value)) {
    fail("INVALID_ARGUMENT", `${path} must be a positive decimal string`, { path });
  }
  return value;
}

function requireDocumentRef(value: unknown, path: string): DocumentRef {
  const obj = requireObject(value, path);
  return obj;
}

function optionalUuid(value: unknown, path: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return requireUuid(value, path);
}

function requireUuid(value: unknown, path: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    fail("INVALID_ARGUMENT", `${path} must be a UUID`, { path });
  }
  return value;
}

function requirePattern(value: unknown, pattern: RegExp, path: string): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    fail("INVALID_ARGUMENT", `${path} has an invalid format`, { path });
  }
  return value;
}

function requireString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== "string") {
    fail("INVALID_ARGUMENT", `${path} must be a string`, { path });
  }
  if (value.length < minLength || value.length > maxLength) {
    fail("INVALID_ARGUMENT", `${path} length must be between ${minLength} and ${maxLength}`, {
      path,
    });
  }
  return value;
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    fail("INVALID_ARGUMENT", `${path} must be an object`, { path });
  }
  return value;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      fail("INVALID_ARGUMENT", `${path}.${key} is not allowed`, { path: `${path}.${key}` });
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code: MaterialConversionErrorCode, message: string, details?: unknown): never {
  throw new MaterialConversionError(code, message, details);
}
