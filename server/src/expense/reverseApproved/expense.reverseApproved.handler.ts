/**
 * expense.reverseApproved — M-expense / expense domain.
 *
 * Reverses an already approved expense through the lifecycle control plane.
 * Contract (frozen):
 *   cloud/contracts/schemas/expense.reverseApproved.request.schema.json
 *   cloud/contracts/schemas/expense.reverseApproved.response.schema.json
 *
 * Layering (single file, explicit boundaries):
 *   - validateRequest  : input validation + error codes
 *   - buildResponse    : business decision / derivation of the committed result
 *   - handler          : orchestration + idempotency (repo access)
 *   - repo             : data access (receipt store, keyed by idempotencyKey)
 */
import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 'u21-expense-lifecycle.design.1' as const;

export const FINANCIAL_DISPOSITION_MODES = [
  'none_internal',
  'retain_unchanged',
  'reverse_unpaid',
  'issue_credit_and_replacement',
] as const;

export type FinancialDispositionMode = (typeof FINANCIAL_DISPOSITION_MODES)[number];

export type JsonObject = Record<string, unknown>;

export interface FinancialDisposition {
  mode: FinancialDispositionMode;
  originalFinancialDocument: JsonObject | null;
  plan: JsonObject;
  bankCommandAllowed: false;
}

export interface ReverseApprovedRequest {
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
}

export interface ReverseApprovedResult {
  expenseId: string;
  lifecycleControlId: string;
  lifecycleEventId: string;
  committedVersion: string;
  replacementExpenseId: null;
  replacementConversionId: null;
  financialDocumentIds: string[];
  physicalPaymentOrRefundSent: false;
  secondCommandDispatched: false;
}

export interface ReverseApprovedResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  receiptId: string;
  businessIntent: JsonObject;
  result: ReverseApprovedResult;
}

export type ReverseApprovedErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'IDEMPOTENCY_CONFLICT'
  | 'LIFECYCLE_STATE_INVALID'
  | 'UNSUPPORTED_FINANCIAL_DISPOSITION';

export interface ReverseApprovedError {
  code: ReverseApprovedErrorCode;
  message: string;
  details: string[];
}

export type ReverseApprovedOutcome =
  | { ok: true; status: 200 | 201; replayed: boolean; body: ReverseApprovedResponse }
  | { ok: false; status: 400 | 409 | 422; error: ReverseApprovedError };

export interface ReverseApprovedReceiptRecord {
  requestFingerprint: string;
  recordedAt: string;
  response: ReverseApprovedResponse;
}

export interface ReverseApprovedRepo {
  find(idempotencyKey: string): ReverseApprovedReceiptRecord | undefined;
  save(idempotencyKey: string, record: ReverseApprovedReceiptRecord): void;
}

export class InMemoryReverseApprovedRepo implements ReverseApprovedRepo {
  private readonly store = new Map<string, ReverseApprovedReceiptRecord>();

  find(idempotencyKey: string): ReverseApprovedReceiptRecord | undefined {
    return this.store.get(idempotencyKey);
  }

  save(idempotencyKey: string, record: ReverseApprovedReceiptRecord): void {
    this.store.set(idempotencyKey, record);
  }

  get size(): number {
    return this.store.size;
  }
}

/* ------------------------------------------------------------------ */
/* constants                                                           */
/* ------------------------------------------------------------------ */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CALENDAR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const COMMITTED_VERSION_PATTERN = /^[1-9][0-9]{0,18}$/;
const APPROVED_EXPENSE_STATUSES: readonly string[] = ['approved', 'APPROVED', 'approval_completed'];

/* ------------------------------------------------------------------ */
/* primitive guards                                                    */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

function isDateTimeWithOffset(value: string): boolean {
  if (!DATE_TIME_PATTERN.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

function readObjectField(
  source: JsonObject,
  key: string,
  path: string,
  details: string[],
): JsonObject | undefined {
  const value = source[key];
  if (!isPlainObject(value)) {
    details.push(`${path}: expected object`);
    return undefined;
  }
  return value;
}

interface StringRule {
  minLength?: number;
  maxLength?: number;
}

function readStringField(
  source: JsonObject,
  key: string,
  path: string,
  rule: StringRule,
  details: string[],
): string | undefined {
  const value = source[key];
  if (typeof value !== 'string') {
    details.push(`${path}: expected string`);
    return undefined;
  }
  const min = rule.minLength ?? 0;
  const max = rule.maxLength ?? Number.MAX_SAFE_INTEGER;
  if (value.length < min || value.length > max) {
    details.push(`${path}: length must be between ${min} and ${max}`);
    return undefined;
  }
  return value;
}

function checkOptionalUuid(
  source: JsonObject,
  keys: readonly string[],
  path: string,
  details: string[],
): void {
  for (const key of keys) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
      details.push(`${path}.${key}: expected uuid`);
    }
  }
}

function pickUuid(source: JsonObject, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && UUID_PATTERN.test(value)) return value;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* request validation                                                  */
/* ------------------------------------------------------------------ */

type ValidationResult =
  | { ok: true; value: ReverseApprovedRequest }
  | { ok: false; error: ReverseApprovedError };

function readDisposition(
  value: unknown,
  path: string,
  details: string[],
): FinancialDisposition | undefined {
  if (!isPlainObject(value)) {
    details.push(`${path}: expected object`);
    return undefined;
  }

  const modeRaw = value['mode'];
  const mode =
    typeof modeRaw === 'string' && (FINANCIAL_DISPOSITION_MODES as readonly string[]).includes(modeRaw)
      ? (modeRaw as FinancialDispositionMode)
      : undefined;
  if (mode === undefined) {
    details.push(`${path}.mode: expected one of ${FINANCIAL_DISPOSITION_MODES.join(', ')}`);
  }

  if (value['bankCommandAllowed'] !== false) {
    details.push(`${path}.bankCommandAllowed: must be false`);
  }

  const plan = readObjectField(value, 'plan', `${path}.plan`, details);

  const originalRaw = value['originalFinancialDocument'];
  let originalFinancialDocument: JsonObject | null | undefined;
  if (originalRaw === null) {
    originalFinancialDocument = null;
  } else if (isPlainObject(originalRaw)) {
    originalFinancialDocument = originalRaw;
    checkOptionalUuid(
      originalRaw,
      ['id', 'financialDocumentId', 'documentId'],
      `${path}.originalFinancialDocument`,
      details,
    );
  } else {
    details.push(`${path}.originalFinancialDocument: expected object or null`);
    originalFinancialDocument = undefined;
  }

  if (mode === undefined || plan === undefined || originalFinancialDocument === undefined) {
    return undefined;
  }

  return { mode, originalFinancialDocument, plan, bankCommandAllowed: false };
}

function validateRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'request body must be a JSON object',
        details: ['$: expected object'],
      },
    };
  }

  if (raw['schemaVersion'] !== SCHEMA_VERSION) {
    return {
      ok: false,
      error: {
        code: 'UNSUPPORTED_SCHEMA_VERSION',
        message: `schemaVersion must be "${SCHEMA_VERSION}"`,
        details: ['$.schemaVersion'],
      },
    };
  }

  const details: string[] = [];

  const expense = readObjectField(raw, 'expense', '$.expense', details);
  const lifecycleControl = readObjectField(raw, 'lifecycleControl', '$.lifecycleControl', details);
  const businessIntent = readObjectField(raw, 'businessIntent', '$.businessIntent', details);
  const sourceContext = readObjectField(raw, 'sourceContext', '$.sourceContext', details);
  const currentExpenseAdmission = readObjectField(
    raw,
    'currentExpenseAdmission',
    '$.currentExpenseAdmission',
    details,
  );
  const impactPlan = readObjectField(raw, 'impactPlan', '$.impactPlan', details);
  const approval = readObjectField(raw, 'approval', '$.approval', details);
  const allEconomicClaimsResolved = readObjectField(
    raw,
    'allEconomicClaimsResolved',
    '$.allEconomicClaimsResolved',
    details,
  );

  if (expense !== undefined) {
    checkOptionalUuid(expense, ['id', 'expenseId'], '$.expense', details);
  }
  if (lifecycleControl !== undefined) {
    checkOptionalUuid(lifecycleControl, ['id', 'lifecycleControlId'], '$.lifecycleControl', details);
  }

  const businessDateRaw = readStringField(raw, 'businessDate', '$.businessDate', {}, details);
  const effectiveAtRaw = readStringField(raw, 'effectiveAt', '$.effectiveAt', {}, details);
  const reason = readStringField(
    raw,
    'reason',
    '$.reason',
    { minLength: 1, maxLength: 2000 },
    details,
  );
  const idempotencyKey = readStringField(
    raw,
    'idempotencyKey',
    '$.idempotencyKey',
    { minLength: 1, maxLength: 128 },
    details,
  );

  let businessDate: string | undefined;
  if (businessDateRaw !== undefined) {
    if (isCalendarDate(businessDateRaw)) {
      businessDate = businessDateRaw;
    } else {
      details.push('$.businessDate: expected calendar date (YYYY-MM-DD)');
    }
  }

  let effectiveAt: string | undefined;
  if (effectiveAtRaw !== undefined) {
    if (isDateTimeWithOffset(effectiveAtRaw)) {
      effectiveAt = effectiveAtRaw;
    } else {
      details.push('$.effectiveAt: expected RFC3339 date-time ending with Z or +-HH:MM');
    }
  }

  const financialDisposition = readDisposition(
    raw['financialDisposition'],
    '$.financialDisposition',
    details,
  );

  if (
    details.length > 0 ||
    expense === undefined ||
    lifecycleControl === undefined ||
    businessIntent === undefined ||
    sourceContext === undefined ||
    currentExpenseAdmission === undefined ||
    impactPlan === undefined ||
    approval === undefined ||
    allEconomicClaimsResolved === undefined ||
    businessDate === undefined ||
    effectiveAt === undefined ||
    reason === undefined ||
    idempotencyKey === undefined ||
    financialDisposition === undefined
  ) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'request failed schema validation',
        details: details.length > 0 ? details : ['$: request is incomplete'],
      },
    };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      expense,
      lifecycleControl,
      businessDate,
      effectiveAt,
      reason,
      businessIntent,
      sourceContext,
      currentExpenseAdmission,
      impactPlan,
      idempotencyKey,
      approval,
      financialDisposition,
      allEconomicClaimsResolved,
    },
  };
}

/* ------------------------------------------------------------------ */
/* deterministic identifiers / fingerprints                            */
/* ------------------------------------------------------------------ */

function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex');
  const chars = hex.slice(0, 32).split('');
  chars[12] = '5';
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  chars[16] = variant;
  const joined = chars.join('');
  return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(
    16,
    20,
  )}-${joined.slice(20, 32)}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) items.push(stableStringify(item));
    return `[${items.join(',')}]`;
  }
  const record = value as JsonObject;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    parts.push(`${JSON.stringify(key)}:${stableStringify(record[key])}`);
  }
  return `{${parts.join(',')}}`;
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

function incrementDecimal(value: string): string | null {
  if (!/^[0-9]{1,19}$/.test(value)) return null;
  const chars: string[] = [];
  for (let i = 0; i < value.length; i += 1) chars.push(value.charAt(i));
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const digit = chars[i] ?? '0';
    if (digit === '9') {
      chars[i] = '0';
      continue;
    }
    chars[i] = String(Number(digit) + 1);
    return chars.join('');
  }
  return `1${chars.join('')}`;
}

function nextCommittedVersion(lifecycleControl: JsonObject): string {
  const raw = lifecycleControl['version'] ?? lifecycleControl['committedVersion'];
  if (typeof raw === 'string') {
    const incremented = incrementDecimal(raw);
    if (incremented !== null && COMMITTED_VERSION_PATTERN.test(incremented)) return incremented;
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    const incremented = incrementDecimal(String(raw));
    if (incremented !== null && COMMITTED_VERSION_PATTERN.test(incremented)) return incremented;
  }
  return '1';
}

/* ------------------------------------------------------------------ */
/* business result                                                     */
/* ------------------------------------------------------------------ */

function buildResponse(request: ReverseApprovedRequest): ReverseApprovedResponse {
  const key = request.idempotencyKey;

  const expenseId = pickUuid(request.expense, ['id', 'expenseId']) ?? deterministicUuid(`expense:${key}`);
  const lifecycleControlId =
    pickUuid(request.lifecycleControl, ['id', 'lifecycleControlId']) ??
    deterministicUuid(`lifecycleControl:${key}`);

  const original = request.financialDisposition.originalFinancialDocument;
  const originalId =
    original === null
      ? undefined
      : pickUuid(original, ['id', 'financialDocumentId', 'documentId']);
  const financialDocumentIds: string[] = originalId === undefined ? [] : [originalId];

  return {
    schemaVersion: SCHEMA_VERSION,
    receiptId: deterministicUuid(`receipt:${key}`),
    businessIntent: request.businessIntent,
    result: {
      expenseId,
      lifecycleControlId,
      lifecycleEventId: deterministicUuid(`lifecycleEvent:${key}`),
      committedVersion: nextCommittedVersion(request.lifecycleControl),
      replacementExpenseId: null,
      replacementConversionId: null,
      financialDocumentIds,
      physicalPaymentOrRefundSent: false,
      secondCommandDispatched: false,
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export interface ReverseApprovedHandlerDeps {
  repo?: ReverseApprovedRepo;
  now?: () => Date;
}

export type ReverseApprovedHandler = (raw: unknown) => ReverseApprovedOutcome;

export function createReverseApprovedHandler(
  deps: ReverseApprovedHandlerDeps = {},
): ReverseApprovedHandler {
  const repo = deps.repo ?? new InMemoryReverseApprovedRepo();
  const now = deps.now ?? (() => new Date());

  return function handleReverseApproved(raw: unknown): ReverseApprovedOutcome {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      const status = validated.error.code === 'UNSUPPORTED_SCHEMA_VERSION' ? 422 : 400;
      return { ok: false, status, error: validated.error };
    }

    const request = validated.value;

    const expenseStatus = request.expense['status'];
    if (typeof expenseStatus === 'string' && !APPROVED_EXPENSE_STATUSES.includes(expenseStatus)) {
      return {
        ok: false,
        status: 409,
        error: {
          code: 'LIFECYCLE_STATE_INVALID',
          message: `expense status "${expenseStatus}" does not allow expense.reverseApproved`,
          details: ['$.expense.status'],
        },
      };
    }

    if (request.financialDisposition.mode === 'issue_credit_and_replacement') {
      return {
        ok: false,
        status: 422,
        error: {
          code: 'UNSUPPORTED_FINANCIAL_DISPOSITION',
          message:
            'issue_credit_and_replacement requires replacement documents and is not allowed by expense.reverseApproved',
          details: ['$.financialDisposition.mode'],
        },
      };
    }

    const requestFingerprint = fingerprint(raw);
    const existing = repo.find(request.idempotencyKey);
    if (existing !== undefined) {
      if (existing.requestFingerprint === requestFingerprint) {
        return { ok: true, status: 200, replayed: true, body: existing.response };
      }
      return {
        ok: false,
        status: 409,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey has already been used with a different payload',
          details: ['$.idempotencyKey'],
        },
      };
    }

    const response = buildResponse(request);
    repo.save(request.idempotencyKey, {
      requestFingerprint,
      recordedAt: now().toISOString(),
      response,
    });

    return { ok: true, status: 201, replayed: false, body: response };
  };
}

export const handleReverseApproved: ReverseApprovedHandler = createReverseApprovedHandler();
