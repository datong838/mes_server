import { createHash, randomUUID } from 'node:crypto';

/**
 * expense.replaceApproved
 *
 * Handler (input validation + orchestration) + service (business rules) + repo
 * (in-memory data access) are co-located in this module, per MES card layout.
 *
 * Frozen contracts:
 *  - urn:mrpmes:expense432:expense.replaceApproved.request
 *  - urn:mrpmes:expense432:expense.replaceApproved.response
 */

export const SCHEMA_VERSION = 'u21-expense-lifecycle.design.1' as const;

export type JsonObject = Record<string, unknown>;

export const FINANCIAL_DISPOSITION_MODES = [
  'none_internal',
  'retain_unchanged',
  'reverse_unpaid',
  'issue_credit_and_replacement',
] as const;

export type FinancialDispositionMode = (typeof FINANCIAL_DISPOSITION_MODES)[number];

export interface FinancialDisposition {
  mode: FinancialDispositionMode;
  originalFinancialDocument: JsonObject | null;
  plan: JsonObject;
  bankCommandAllowed: false;
}

export interface ReplaceApprovedRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  expense: JsonObject;
  lifecycleControl: JsonObject;
  businessDate: string;
  effectiveAt: string;
  reason: string;
  businessIntent: JsonObject;
  sourceContext: JsonObject;
  currentExpenseAdmission: JsonObject;
  impactPlan: JsonObject;
  idempotencyKey: string;
  approval: JsonObject;
  financialDisposition: FinancialDisposition;
  allEconomicClaimsResolved: JsonObject;
  replacementDraft: JsonObject;
  replacementDraftRevisionId: string;
  replacementContentDigest: string;
  conversionApproval: JsonObject;
}

export interface ReplaceApprovedResult {
  expenseId: string;
  lifecycleControlId: string;
  lifecycleEventId: string;
  committedVersion: string;
  replacementExpenseId: string;
  replacementConversionId: string;
  financialDocumentIds: string[];
  physicalPaymentOrRefundSent: false;
  secondCommandDispatched: false;
}

export interface ReplaceApprovedResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  receiptId: string;
  businessIntent: JsonObject;
  result: ReplaceApprovedResult;
}

export type ReplaceApprovedErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'PRECONDITION_FAILED';

const HTTP_STATUS_BY_CODE: Record<ReplaceApprovedErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  PRECONDITION_FAILED: 412,
};

export class ExpenseReplaceApprovedError extends Error {
  readonly code: ReplaceApprovedErrorCode;
  readonly httpStatus: number;
  readonly details: JsonObject;

  constructor(code: ReplaceApprovedErrorCode, message: string, details: JsonObject = {}) {
    super(message);
    this.name = 'ExpenseReplaceApprovedError';
    this.code = code;
    this.httpStatus = HTTP_STATUS_BY_CODE[code];
    this.details = details;
  }
}

function invalidArgument(message: string, details: JsonObject = {}): ExpenseReplaceApprovedError {
  return new ExpenseReplaceApprovedError('INVALID_ARGUMENT', message, details);
}

function preconditionFailed(message: string, details: JsonObject = {}): ExpenseReplaceApprovedError {
  return new ExpenseReplaceApprovedError('PRECONDITION_FAILED', message, details);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMITTED_VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_FINANCIAL_DOCUMENTS = 10_000;

const REQUEST_KEYS = [
  'schemaVersion',
  'expense',
  'lifecycleControl',
  'businessDate',
  'effectiveAt',
  'reason',
  'businessIntent',
  'sourceContext',
  'currentExpenseAdmission',
  'impactPlan',
  'idempotencyKey',
  'approval',
  'financialDisposition',
  'allEconomicClaimsResolved',
  'replacementDraft',
  'replacementDraftRevisionId',
  'replacementContentDigest',
  'conversionApproval',
] as const;

const FINANCIAL_DISPOSITION_KEYS = [
  'mode',
  'originalFinancialDocument',
  'plan',
  'bankCommandAllowed',
] as const;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, path: string): JsonObject {
  if (!isJsonObject(value)) {
    throw invalidArgument(`${path} must be an object`, { path });
  }
  return value;
}

function requireString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    throw invalidArgument(`${path} must be a string`, { path });
  }
  if (value.length < minLength || value.length > maxLength) {
    throw invalidArgument(`${path} length must be between ${minLength} and ${maxLength}`, {
      path,
      length: value.length,
    });
  }
  return value;
}

function requireUuid(value: unknown, path: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalidArgument(`${path} must be a uuid`, { path });
  }
  return value;
}

function requireSha256Hex(value: unknown, path: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw invalidArgument(`${path} must be 64 lowercase hex characters`, { path });
  }
  return value;
}

function requireBusinessDate(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw invalidArgument(`${path} must be a date string`, { path });
  }
  const match = BUSINESS_DATE_PATTERN.exec(value);
  if (match === null) {
    throw invalidArgument(`${path} must match YYYY-MM-DD`, { path, value });
  }
  const year = Number(match[1] ?? '');
  const month = Number(match[2] ?? '');
  const day = Number(match[3] ?? '');
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw invalidArgument(`${path} is not a real calendar date`, { path, value });
  }
  return value;
}

function requireDateTimeWithOffset(value: unknown, path: string): string {
  if (typeof value !== 'string' || !DATE_TIME_PATTERN.test(value)) {
    throw invalidArgument(`${path} must be an RFC 3339 date-time with an explicit offset`, { path });
  }
  if (Number.isNaN(Date.parse(value))) {
    throw invalidArgument(`${path} is not a parseable date-time`, { path, value });
  }
  return value;
}

function requireDispositionMode(value: unknown, path: string): FinancialDispositionMode {
  if (typeof value !== 'string' || !(FINANCIAL_DISPOSITION_MODES as readonly string[]).includes(value)) {
    throw invalidArgument(`${path} must be one of ${FINANCIAL_DISPOSITION_MODES.join('|')}`, { path });
  }
  return value as FinancialDispositionMode;
}

function parseFinancialDisposition(raw: unknown): FinancialDisposition {
  const value = requireObject(raw, 'financialDisposition');
  for (const key of Object.keys(value)) {
    if (!(FINANCIAL_DISPOSITION_KEYS as readonly string[]).includes(key)) {
      throw invalidArgument(`financialDisposition.${key} is not a known field`, { field: key });
    }
  }
  for (const key of FINANCIAL_DISPOSITION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw invalidArgument(`financialDisposition.${key} is required`, { field: key });
    }
  }

  const mode = requireDispositionMode(value.mode, 'financialDisposition.mode');
  const plan = requireObject(value.plan, 'financialDisposition.plan');
  if (value.bankCommandAllowed !== false) {
    throw invalidArgument('financialDisposition.bankCommandAllowed must be false', {
      field: 'financialDisposition.bankCommandAllowed',
    });
  }

  const originalFinancialDocument = value.originalFinancialDocument;
  if (originalFinancialDocument !== null && !isJsonObject(originalFinancialDocument)) {
    throw invalidArgument('financialDisposition.originalFinancialDocument must be an object or null', {
      field: 'financialDisposition.originalFinancialDocument',
    });
  }

  return {
    mode,
    plan,
    originalFinancialDocument: originalFinancialDocument === null ? null : requireObject(originalFinancialDocument, 'financialDisposition.originalFinancialDocument'),
    bankCommandAllowed: false,
  };
}

function parseReplaceApprovedRequest(raw: unknown): ReplaceApprovedRequest {
  const value = requireObject(raw, 'request');

  for (const key of Object.keys(value)) {
    if (!(REQUEST_KEYS as readonly string[]).includes(key)) {
      throw invalidArgument(`request.${key} is not a known field`, { field: key });
    }
  }
  for (const key of REQUEST_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw invalidArgument(`request.${key} is required`, { field: key });
    }
  }

  if (value.schemaVersion !== SCHEMA_VERSION) {
    throw invalidArgument(`request.schemaVersion must be ${SCHEMA_VERSION}`, {
      field: 'schemaVersion',
    });
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    expense: requireObject(value.expense, 'expense'),
    lifecycleControl: requireObject(value.lifecycleControl, 'lifecycleControl'),
    businessDate: requireBusinessDate(value.businessDate, 'businessDate'),
    effectiveAt: requireDateTimeWithOffset(value.effectiveAt, 'effectiveAt'),
    reason: requireString(value.reason, 'reason', 1, 2000),
    businessIntent: requireObject(value.businessIntent, 'businessIntent'),
    sourceContext: requireObject(value.sourceContext, 'sourceContext'),
    currentExpenseAdmission: requireObject(value.currentExpenseAdmission, 'currentExpenseAdmission'),
    impactPlan: requireObject(value.impactPlan, 'impactPlan'),
    idempotencyKey: requireString(value.idempotencyKey, 'idempotencyKey', 1, 128),
    approval: requireObject(value.approval, 'approval'),
    financialDisposition: parseFinancialDisposition(value.financialDisposition),
    allEconomicClaimsResolved: requireObject(value.allEconomicClaimsResolved, 'allEconomicClaimsResolved'),
    replacementDraft: requireObject(value.replacementDraft, 'replacementDraft'),
    replacementDraftRevisionId: requireUuid(value.replacementDraftRevisionId, 'replacementDraftRevisionId'),
    replacementContentDigest: requireSha256Hex(value.replacementContentDigest, 'replacementContentDigest'),
    conversionApproval: requireObject(value.conversionApproval, 'conversionApproval'),
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.keys(value as JsonObject)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as JsonObject)[key])}`);
  return `{${entries.join(',')}}`;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function readUuidIdentifier(observed: JsonObject, path: string, candidates: readonly string[]): string {
  for (const candidate of candidates) {
    const candidateValue = observed[candidate];
    if (typeof candidateValue === 'string' && UUID_PATTERN.test(candidateValue)) {
      return candidateValue;
    }
  }
  throw invalidArgument(
    `${path} must carry a uuid identifier (expected one of ${candidates.join(', ')})`,
    { path, candidates: [...candidates] },
  );
}

function collectFinancialDocumentIds(plan: JsonObject): string[] {
  const collected: string[] = [];

  const directIds = plan.financialDocumentIds;
  if (directIds !== undefined) {
    if (!Array.isArray(directIds)) {
      throw invalidArgument('financialDisposition.plan.financialDocumentIds must be an array', {
        path: 'financialDisposition.plan.financialDocumentIds',
      });
    }
    for (let index = 0; index < directIds.length; index += 1) {
      collected.push(
        requireUuid(directIds[index], `financialDisposition.plan.financialDocumentIds[${index}]`),
      );
    }
  }

  const documentRefs = plan.financialDocuments;
  if (documentRefs !== undefined) {
    if (!Array.isArray(documentRefs)) {
      throw invalidArgument('financialDisposition.plan.financialDocuments must be an array', {
        path: 'financialDisposition.plan.financialDocuments',
      });
    }
    for (let index = 0; index < documentRefs.length; index += 1) {
      const ref = requireObject(
        documentRefs[index],
        `financialDisposition.plan.financialDocuments[${index}]`,
      );
      collected.push(
        requireUuid(
          ref.documentId,
          `financialDisposition.plan.financialDocuments[${index}].documentId`,
        ),
      );
    }
  }

  const uniqueIds = [...new Set(collected)];
  if (uniqueIds.length > MAX_FINANCIAL_DOCUMENTS) {
    throw invalidArgument(
      `financialDocumentIds must contain at most ${MAX_FINANCIAL_DOCUMENTS} items`,
      { size: uniqueIds.length },
    );
  }
  return uniqueIds;
}

export interface IdempotencyRecord {
  readonly requestDigest: string;
  readonly response: ReplaceApprovedResponse;
}

export interface LifecycleRecord {
  readonly committedVersion: number;
  readonly replacementConversionId: string;
}

export interface ExpenseRecord {
  readonly lifecycleControlId: string;
  readonly replacementExpenseId: string;
}

export interface ReplaceApprovedRepository {
  readonly idempotency: Map<string, IdempotencyRecord>;
  readonly lifecycles: Map<string, LifecycleRecord>;
  readonly expenses: Map<string, ExpenseRecord>;
}

export function createReplaceApprovedRepository(): ReplaceApprovedRepository {
  return {
    idempotency: new Map<string, IdempotencyRecord>(),
    lifecycles: new Map<string, LifecycleRecord>(),
    expenses: new Map<string, ExpenseRecord>(),
  };
}

export interface ReplaceApprovedHandler {
  replaceApproved(raw: unknown): ReplaceApprovedResponse;
}

function executeReplaceApproved(
  raw: unknown,
  repository: ReplaceApprovedRepository,
): ReplaceApprovedResponse {
  // 1. input validation (handler responsibility)
  const request = parseReplaceApprovedRequest(raw);
  const requestDigest = sha256Hex(stableStringify(raw));

  // 2. idempotency (repo responsibility) — replay or conflict
  const existing = repository.idempotency.get(request.idempotencyKey);
  if (existing !== undefined) {
    if (existing.requestDigest !== requestDigest) {
      throw new ExpenseReplaceApprovedError(
        'IDEMPOTENCY_KEY_CONFLICT',
        `idempotencyKey ${request.idempotencyKey} was already used with a different payload`,
        { idempotencyKey: request.idempotencyKey },
      );
    }
    return cloneJson(existing.response);
  }

  // 3. business rules (service responsibility)
  const expenseId = readUuidIdentifier(request.expense, 'expense', [
    'expenseId',
    'id',
    'documentId',
  ]);
  const lifecycleControlId = readUuidIdentifier(request.lifecycleControl, 'lifecycleControl', [
    'lifecycleControlId',
    'id',
    'documentId',
  ]);

  if (
    request.financialDisposition.mode !== 'none_internal' &&
    request.financialDisposition.originalFinancialDocument === null
  ) {
    throw preconditionFailed(
      'financialDisposition.originalFinancialDocument is required unless mode is none_internal',
      { mode: request.financialDisposition.mode },
    );
  }

  const financialDocumentIds = collectFinancialDocumentIds(request.financialDisposition.plan);

  const currentLifecycle = repository.lifecycles.get(lifecycleControlId);
  const currentVersion = currentLifecycle === undefined ? 0 : currentLifecycle.committedVersion;
  const nextVersion = currentVersion + 1;
  const committedVersion = String(nextVersion);
  if (!COMMITTED_VERSION_PATTERN.test(committedVersion)) {
    throw preconditionFailed('lifecycle control exhausted the committedVersion space', {
      lifecycleControlId,
      committedVersion,
    });
  }

  const replacementExpenseId = randomUUID();
  const replacementConversionId = randomUUID();
  const lifecycleEventId = randomUUID();
  const receiptId = randomUUID();

  const response: ReplaceApprovedResponse = {
    schemaVersion: SCHEMA_VERSION,
    receiptId,
    businessIntent: cloneJson(request.businessIntent),
    result: {
      expenseId,
      lifecycleControlId,
      lifecycleEventId,
      committedVersion,
      replacementExpenseId,
      replacementConversionId,
      financialDocumentIds,
      physicalPaymentOrRefundSent: false,
      secondCommandDispatched: false,
    },
  };

  // 4. persist (repo responsibility)
  repository.lifecycles.set(lifecycleControlId, {
    committedVersion: nextVersion,
    replacementConversionId,
  });
  repository.expenses.set(expenseId, { lifecycleControlId, replacementExpenseId });
  repository.idempotency.set(request.idempotencyKey, {
    requestDigest,
    response: cloneJson(response),
  });

  return response;
}

export function createReplaceApprovedHandler(
  repository: ReplaceApprovedRepository = createReplaceApprovedRepository(),
): ReplaceApprovedHandler {
  return {
    replaceApproved(raw: unknown): ReplaceApprovedResponse {
      return executeReplaceApproved(raw, repository);
    },
  };
}

const defaultRepository = createReplaceApprovedRepository();
const defaultHandler = createReplaceApprovedHandler(defaultRepository);

/** Module level entry point bound to the process-wide in-memory repository. */
export function replaceApproved(raw: unknown): ReplaceApprovedResponse {
  return defaultHandler.replaceApproved(raw);
}

export const expenseReplaceApprovedHandler = {
  replaceApproved,
  createReplaceApprovedHandler,
  createReplaceApprovedRepository,
};
