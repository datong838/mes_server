/**
 * purchase.adoptSupplierQuotation — adopt a supplier quotation into the commercial revision.
 *
 * Layers are kept in one module (allowed by the task card) but strictly separated:
 *   handler -> validateAdoptSupplierQuotationRequest + adoptSupplierQuotation (input validation, orchestration, error codes)
 *   service -> policy / approval-binding / commercial-revision invariants (inside adoptSupplierQuotation)
 *   repo    -> AdoptionRepo port + createInMemoryAdoptionRepo reference adapter
 *
 * Field shapes are frozen by the contract schemas
 * cloud/contracts/schemas/purchase.adoptSupplierQuotation.{request,response}.schema.json.
 */
import { createHash, randomUUID } from 'node:crypto';

export const ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION = 'u21-supplier-quotation.design.1' as const;
export type AdoptSupplierQuotationSchemaVersion = typeof ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;
const ZERO_DECIMAL_PATTERN = /^0(?:\.0+)?$/;
const ZONE_SUFFIX_PATTERN = /(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

const REQUEST_KEYS = [
  'schemaVersion',
  'idempotencyKey',
  'policyRevisionId',
  'sourceContext',
  'reason',
  'approvalBindingId',
  'purchaseOrder',
  'purchaseOrderLine',
  'quote',
  'quoteScopeId',
  'activeApprovalDecisionId',
  'expectedCommercialRevisionId',
  'pricingQuantity',
  'targetScope',
  'commercialImpact',
] as const;
const REQUEST_KEY_SET: ReadonlySet<string> = new Set<string>(REQUEST_KEYS);

/** `document.ref` / `observed` references are opaque ids from upstream aggregates. */
export interface EntityRef {
  readonly id: string;
}

export interface AdoptSupplierQuotationRequest {
  readonly schemaVersion: AdoptSupplierQuotationSchemaVersion;
  readonly idempotencyKey: string;
  readonly policyRevisionId: string;
  readonly sourceContext: EntityRef;
  readonly reason: string;
  readonly approvalBindingId: string;
  readonly purchaseOrder: EntityRef;
  readonly purchaseOrderLine: EntityRef;
  readonly quote: EntityRef;
  readonly quoteScopeId: string;
  readonly activeApprovalDecisionId: string;
  readonly expectedCommercialRevisionId: string | null;
  readonly pricingQuantity: string;
  readonly targetScope: EntityRef;
  readonly commercialImpact: EntityRef;
}

export interface AdoptionResult {
  readonly quoteScopeId: string;
  readonly purchaseOrderId: string;
  readonly purchaseOrderLineId: string;
  readonly quoteId: string;
  readonly policyRevisionId: string;
  readonly approvalBindingId: string;
  readonly activeApprovalDecisionId: string;
  readonly previousCommercialRevisionId: string | null;
  readonly commercialRevisionId: string;
  readonly pricingQuantity: string;
  readonly sourceContextId: string;
  readonly targetScopeId: string;
  readonly commercialImpactId: string;
  readonly reason: string;
}

export interface AdoptSupplierQuotationResponse {
  readonly schemaVersion: AdoptSupplierQuotationSchemaVersion;
  readonly receiptId: string;
  readonly snapshotId: string;
  readonly completedAt: string;
  readonly replayed: false;
  readonly result: AdoptionResult;
}

export type DomainErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'QUOTE_SCOPE_NOT_FOUND'
  | 'PURCHASE_ORDER_SCOPE_MISMATCH'
  | 'PURCHASE_ORDER_LINE_SCOPE_MISMATCH'
  | 'QUOTE_NOT_IN_SCOPE'
  | 'QUOTE_ALREADY_ADOPTED'
  | 'POLICY_REVISION_MISMATCH'
  | 'APPROVAL_BINDING_MISMATCH'
  | 'APPROVAL_DECISION_NOT_ACTIVE'
  | 'COMMERCIAL_REVISION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface DomainError {
  readonly code: DomainErrorCode;
  readonly status: number;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DomainError };

export interface FieldError {
  readonly path: string;
  readonly message: string;
}

export type ValidationResult =
  | { readonly ok: true; readonly value: AdoptSupplierQuotationRequest }
  | { readonly ok: false; readonly errors: readonly FieldError[] };

/* ------------------------------------------------------------------ repo port */

export interface QuoteScopeState {
  readonly quoteScopeId: string;
  readonly purchaseOrderId: string;
  readonly purchaseOrderLineId: string;
  readonly policyRevisionId: string;
  readonly approvalBindingId: string;
  readonly activeApprovalDecisionId: string;
  readonly commercialRevisionId: string;
  readonly quoteIds: readonly string[];
  readonly adoptedQuoteId: string | null;
}

export interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly response: AdoptSupplierQuotationResponse;
}

export interface ScopeUpdate {
  readonly quoteScopeId: string;
  readonly commercialRevisionId: string;
  readonly adoptedQuoteId: string;
}

export interface AdoptionCommit {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly response: AdoptSupplierQuotationResponse;
  readonly scopeUpdate: ScopeUpdate;
}

export interface AdoptionRepo {
  findIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;
  getQuoteScopeState(quoteScopeId: string): Promise<QuoteScopeState | undefined>;
  commit(entry: AdoptionCommit): Promise<void>;
}

export interface AdoptionDeps {
  readonly repo: AdoptionRepo;
  readonly now: () => Date;
  readonly newId: () => string;
}

export interface InMemoryAdoptionRepo extends AdoptionRepo {
  readonly records: ReadonlyMap<string, IdempotencyRecord>;
  readonly commitments: readonly AdoptionCommit[];
  scopeState(quoteScopeId: string): Promise<QuoteScopeState | undefined>;
}

/** Reference adapter used by tests and local runs; production wires a SQL-backed adapter. */
export function createInMemoryAdoptionRepo(seed: readonly QuoteScopeState[] = []): InMemoryAdoptionRepo {
  const scopes = new Map<string, QuoteScopeState>();
  for (const state of seed) {
    scopes.set(state.quoteScopeId, { ...state });
  }
  const records = new Map<string, IdempotencyRecord>();
  const commitments: AdoptionCommit[] = [];

  return {
    records,
    commitments,
    async scopeState(quoteScopeId: string): Promise<QuoteScopeState | undefined> {
      return scopes.get(quoteScopeId);
    },
    async findIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
      return records.get(idempotencyKey);
    },
    async getQuoteScopeState(quoteScopeId: string): Promise<QuoteScopeState | undefined> {
      return scopes.get(quoteScopeId);
    },
    async commit(entry: AdoptionCommit): Promise<void> {
      const current = scopes.get(entry.scopeUpdate.quoteScopeId);
      if (current !== undefined) {
        scopes.set(current.quoteScopeId, {
          ...current,
          commercialRevisionId: entry.scopeUpdate.commercialRevisionId,
          adoptedQuoteId: entry.scopeUpdate.adoptedQuoteId,
        });
      }
      records.set(entry.idempotencyKey, { fingerprint: entry.fingerprint, response: entry.response });
      commitments.push(entry);
    },
  };
}

export function createSystemAdoptionDeps(repo: AdoptionRepo): AdoptionDeps {
  return {
    repo,
    now: () => new Date(),
    newId: () => randomUUID(),
  };
}

/* -------------------------------------------------------------- validation */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function required<T>(value: T | undefined, field: string): T {
  if (value === undefined) {
    throw new Error(`validation invariant violated for field ${field}`);
  }
  return value;
}

function readString(
  raw: Record<string, unknown>,
  key: string,
  errors: FieldError[],
  minLength: number,
  maxLength: number,
): string | undefined {
  const value = raw[key];
  if (typeof value !== 'string') {
    errors.push({ path: key, message: 'must be a string' });
    return undefined;
  }
  if (value.length < minLength || value.length > maxLength) {
    errors.push({ path: key, message: `must have a length between ${minLength} and ${maxLength}` });
    return undefined;
  }
  return value;
}

function readUuid(raw: Record<string, unknown>, key: string, errors: FieldError[]): string | undefined {
  const value = raw[key];
  if (typeof value !== 'string') {
    errors.push({ path: key, message: 'must be a uuid string' });
    return undefined;
  }
  if (!UUID_PATTERN.test(value)) {
    errors.push({ path: key, message: 'must be a uuid string' });
    return undefined;
  }
  return value;
}

function readUuidOrNull(
  raw: Record<string, unknown>,
  key: string,
  errors: FieldError[],
): string | null | undefined {
  if (raw[key] === null) {
    return null;
  }
  return readUuid(raw, key, errors);
}

function readRef(raw: Record<string, unknown>, key: string, errors: FieldError[]): EntityRef | undefined {
  const value = raw[key];
  if (!isPlainObject(value)) {
    errors.push({ path: key, message: 'must be an object carrying a non-empty string id' });
    return undefined;
  }
  const id = value['id'];
  if (typeof id !== 'string' || id.length === 0) {
    errors.push({ path: `${key}.id`, message: 'must be a non-empty string' });
    return undefined;
  }
  return { id };
}

function readPricingQuantity(
  raw: Record<string, unknown>,
  key: string,
  errors: FieldError[],
): string | undefined {
  const value = raw[key];
  if (typeof value !== 'string') {
    errors.push({ path: key, message: 'must be a decimal string' });
    return undefined;
  }
  if (!DECIMAL_PATTERN.test(value) || ZERO_DECIMAL_PATTERN.test(value)) {
    errors.push({
      path: key,
      message: 'must be a strictly positive decimal string (max 14 integer and 6 fraction digits)',
    });
    return undefined;
  }
  return value;
}

/**
 * Handler-level input validation against the frozen request schema
 * (additionalProperties:false, required list, formats, decimal pattern).
 */
export function validateAdoptSupplierQuotationRequest(input: unknown): ValidationResult {
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ path: '$', message: 'request body must be a JSON object' }] };
  }
  const raw = input;
  const errors: FieldError[] = [];

  for (const key of Object.keys(raw)) {
    if (!REQUEST_KEY_SET.has(key)) {
      errors.push({ path: key, message: 'unknown property is not allowed by the request schema' });
    }
  }

  if (raw['schemaVersion'] !== ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION) {
    errors.push({
      path: 'schemaVersion',
      message: `must equal ${ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION}`,
    });
  }

  const idempotencyKey = readString(raw, 'idempotencyKey', errors, 1, 128);
  const policyRevisionId = readUuid(raw, 'policyRevisionId', errors);
  const sourceContext = readRef(raw, 'sourceContext', errors);
  const reason = readString(raw, 'reason', errors, 1, 2000);
  const approvalBindingId = readUuid(raw, 'approvalBindingId', errors);
  const purchaseOrder = readRef(raw, 'purchaseOrder', errors);
  const purchaseOrderLine = readRef(raw, 'purchaseOrderLine', errors);
  const quote = readRef(raw, 'quote', errors);
  const quoteScopeId = readUuid(raw, 'quoteScopeId', errors);
  const activeApprovalDecisionId = readUuid(raw, 'activeApprovalDecisionId', errors);
  const expectedCommercialRevisionId = readUuidOrNull(raw, 'expectedCommercialRevisionId', errors);
  const pricingQuantity = readPricingQuantity(raw, 'pricingQuantity', errors);
  const targetScope = readRef(raw, 'targetScope', errors);
  const commercialImpact = readRef(raw, 'commercialImpact', errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      schemaVersion: ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION,
      idempotencyKey: required(idempotencyKey, 'idempotencyKey'),
      policyRevisionId: required(policyRevisionId, 'policyRevisionId'),
      sourceContext: required(sourceContext, 'sourceContext'),
      reason: required(reason, 'reason'),
      approvalBindingId: required(approvalBindingId, 'approvalBindingId'),
      purchaseOrder: required(purchaseOrder, 'purchaseOrder'),
      purchaseOrderLine: required(purchaseOrderLine, 'purchaseOrderLine'),
      quote: required(quote, 'quote'),
      quoteScopeId: required(quoteScopeId, 'quoteScopeId'),
      activeApprovalDecisionId: required(activeApprovalDecisionId, 'activeApprovalDecisionId'),
      expectedCommercialRevisionId: required(
        expectedCommercialRevisionId,
        'expectedCommercialRevisionId',
      ),
      pricingQuantity: required(pricingQuantity, 'pricingQuantity'),
      targetScope: required(targetScope, 'targetScope'),
      commercialImpact: required(commercialImpact, 'commercialImpact'),
    },
  };
}

/* ------------------------------------------------------------------ helpers */

function fail(
  code: DomainErrorCode,
  status: number,
  message: string,
  details?: Record<string, unknown>,
): HandlerResult<never> {
  const error: DomainError =
    details === undefined ? { code, status, message } : { code, status, message, details };
  return { ok: false, error };
}

function canonicalize(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (kind === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(obj[key])}`).join(',')}}`;
  }
  return 'null';
}

function fingerprintRequest(request: AdoptSupplierQuotationRequest): string {
  return createHash('sha256').update(canonicalize(request)).digest('hex');
}

function formatCompletedAt(now: Date): string {
  const iso = now.toISOString();
  if (!ZONE_SUFFIX_PATTERN.test(iso)) {
    throw new Error(`clock produced an instant without a timezone designator: ${iso}`);
  }
  return iso;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* ------------------------------------------------------------------ handler */

export async function adoptSupplierQuotation(
  rawInput: unknown,
  deps: AdoptionDeps,
): Promise<HandlerResult<AdoptSupplierQuotationResponse>> {
  const validation = validateAdoptSupplierQuotationRequest(rawInput);
  if (!validation.ok) {
    return fail(
      'INVALID_REQUEST',
      400,
      'request body does not satisfy purchase.adoptSupplierQuotation.request schema',
      { errors: validation.errors },
    );
  }

  const request = validation.value;
  const fingerprint = fingerprintRequest(request);

  try {
    // Idempotency runs before any business rule so replays stay cheap and stable.
    const previous = await deps.repo.findIdempotencyRecord(request.idempotencyKey);
    if (previous !== undefined) {
      if (previous.fingerprint !== fingerprint) {
        return fail(
          'IDEMPOTENCY_CONFLICT',
          409,
          'idempotencyKey was already used with a different request payload',
          { idempotencyKey: request.idempotencyKey },
        );
      }
      // The frozen response schema pins `replayed` to the constant false, so a replay
      // returns the byte-identical original receipt (same receiptId/snapshotId/completedAt).
      return { ok: true, value: previous.response };
    }

    const scope = await deps.repo.getQuoteScopeState(request.quoteScopeId);
    if (scope === undefined) {
      return fail('QUOTE_SCOPE_NOT_FOUND', 404, `quote scope ${request.quoteScopeId} does not exist`);
    }
    if (scope.purchaseOrderId !== request.purchaseOrder.id) {
      return fail(
        'PURCHASE_ORDER_SCOPE_MISMATCH',
        409,
        `quote scope ${scope.quoteScopeId} belongs to purchase order ${scope.purchaseOrderId}`,
      );
    }
    if (scope.purchaseOrderLineId !== request.purchaseOrderLine.id) {
      return fail(
        'PURCHASE_ORDER_LINE_SCOPE_MISMATCH',
        409,
        `quote scope ${scope.quoteScopeId} belongs to purchase order line ${scope.purchaseOrderLineId}`,
      );
    }
    if (!scope.quoteIds.includes(request.quote.id)) {
      return fail(
        'QUOTE_NOT_IN_SCOPE',
        409,
        `quote ${request.quote.id} is not part of quote scope ${scope.quoteScopeId}`,
      );
    }
    if (scope.adoptedQuoteId === request.quote.id) {
      return fail(
        'QUOTE_ALREADY_ADOPTED',
        409,
        `quote ${request.quote.id} is already adopted in scope ${scope.quoteScopeId}`,
      );
    }
    if (scope.policyRevisionId !== request.policyRevisionId) {
      return fail(
        'POLICY_REVISION_MISMATCH',
        409,
        `policy revision ${request.policyRevisionId} is not the active revision of the scope`,
      );
    }
    if (scope.approvalBindingId !== request.approvalBindingId) {
      return fail(
        'APPROVAL_BINDING_MISMATCH',
        409,
        `approval binding ${request.approvalBindingId} is not bound to the scope`,
      );
    }
    if (scope.activeApprovalDecisionId !== request.activeApprovalDecisionId) {
      return fail(
        'APPROVAL_DECISION_NOT_ACTIVE',
        409,
        `approval decision ${request.activeApprovalDecisionId} is not the active decision`,
      );
    }
    if (scope.commercialRevisionId !== request.expectedCommercialRevisionId) {
      return fail(
        'COMMERCIAL_REVISION_CONFLICT',
        409,
        `expected commercial revision does not match the current revision ${scope.commercialRevisionId}`,
        {
          expectedCommercialRevisionId: request.expectedCommercialRevisionId,
          currentCommercialRevisionId: scope.commercialRevisionId,
        },
      );
    }

    const commercialRevisionId = deps.newId();
    const completedAt = formatCompletedAt(deps.now());
    const response: AdoptSupplierQuotationResponse = {
      schemaVersion: ADOPT_SUPPLIER_QUOTATION_SCHEMA_VERSION,
      receiptId: deps.newId(),
      snapshotId: deps.newId(),
      completedAt,
      replayed: false,
      result: {
        quoteScopeId: scope.quoteScopeId,
        purchaseOrderId: scope.purchaseOrderId,
        purchaseOrderLineId: scope.purchaseOrderLineId,
        quoteId: request.quote.id,
        policyRevisionId: request.policyRevisionId,
        approvalBindingId: request.approvalBindingId,
        activeApprovalDecisionId: request.activeApprovalDecisionId,
        previousCommercialRevisionId: scope.commercialRevisionId,
        commercialRevisionId,
        pricingQuantity: request.pricingQuantity,
        sourceContextId: request.sourceContext.id,
        targetScopeId: request.targetScope.id,
        commercialImpactId: request.commercialImpact.id,
        reason: request.reason,
      },
    };

    await deps.repo.commit({
      idempotencyKey: request.idempotencyKey,
      fingerprint,
      response,
      scopeUpdate: {
        quoteScopeId: request.quoteScopeId,
        commercialRevisionId,
        adoptedQuoteId: request.quote.id,
      },
    });

    return { ok: true, value: response };
  } catch (error) {
    return fail('INTERNAL_ERROR', 500, `adoption persistence failure: ${describeError(error)}`);
  }
}

export function createAdoptSupplierQuotationHandler(deps: AdoptionDeps) {
  return (rawInput: unknown): Promise<HandlerResult<AdoptSupplierQuotationResponse>> =>
    adoptSupplierQuotation(rawInput, deps);
}
