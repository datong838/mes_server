/**
 * expense.restoreApproved — 将因暂停/撤销而失去 approved 的费用恢复为 approved 生命周期状态。
 *
 * 分层（同文件内显式分区）：
 *  - handler : 入参校验（对齐冻结契约 expense.restoreApproved.request.schema.json）+ 编排
 *  - service : 幂等判定、生命周期事件与回执构造
 *  - repo    : 幂等回执存储（内存实现，可注入替换）
 *
 * 契约不变量：
 *  - financialDisposition.bankCommandAllowed 必须为 false
 *  - result.physicalPaymentOrRefundSent / result.secondCommandDispatched 恒为 false
 *  - result.replacementExpenseId / result.replacementConversionId 恒为 null
 *  - result.committedVersion 匹配 ^[1-9][0-9]{0,18}$
 */
import { createHash } from 'node:crypto';

export const EXPENSE_RESTORE_APPROVED_API = 'expense.restoreApproved';
export const EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION = 'u21-expense-lifecycle.design.1';

export type JsonObject = Record<string, unknown>;

export type RestoreApprovedErrorCode =
  | 'INVALID_ARGUMENT'
  | 'VALIDATION_FAILED'
  | 'ILLEGAL_STATE_TRANSITION'
  | 'ECONOMIC_CLAIMS_UNRESOLVED'
  | 'IDEMPOTENCY_KEY_REUSED';

export class RestoreApprovedError extends Error {
  readonly code: RestoreApprovedErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: RestoreApprovedErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RestoreApprovedError';
    this.code = code;
    this.details = details;
  }
}

function fail(
  code: RestoreApprovedErrorCode,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new RestoreApprovedError(code, message, details);
}

/* ------------------------------------------------------------------ */
/* 常量与校验原语                                                       */
/* ------------------------------------------------------------------ */

const TOP_LEVEL_KEYS = [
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
] as const;

const FINANCIAL_DISPOSITION_KEYS = [
  'mode',
  'originalFinancialDocument',
  'plan',
  'bankCommandAllowed',
] as const;

const FINANCIAL_DISPOSITION_MODES = [
  'none_internal',
  'retain_unchanged',
  'reverse_unpaid',
  'issue_credit_and_replacement',
] as const;

export type FinancialDispositionMode = (typeof FINANCIAL_DISPOSITION_MODES)[number];

const RESTORABLE_LIFECYCLE_STATES = ['suspended', 'restore_pending', 'reversed'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[1-9][0-9]{0,18}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertObject(value: unknown, path: string): JsonObject {
  if (!isPlainObject(value)) {
    fail('VALIDATION_FAILED', `${path} must be an object`, { path });
  }
  return value;
}

function assertNoUnknownKeys(
  obj: JsonObject,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set<string>(allowed);
  const unknown = Object.keys(obj).filter((key) => !allowedSet.has(key));
  if (unknown.length > 0) {
    fail('VALIDATION_FAILED', `${path} contains unsupported properties: ${unknown.join(', ')}`, {
      path,
      unknown,
    });
  }
}

function assertString(value: unknown, path: string, minLength: number, maxLength: number): string {
  if (typeof value !== 'string') {
    fail('VALIDATION_FAILED', `${path} must be a string`, { path });
  }
  if (value.length < minLength || value.length > maxLength) {
    fail(
      'VALIDATION_FAILED',
      `${path} length must be between ${minLength} and ${maxLength}`,
      { path, length: value.length },
    );
  }
  return value;
}

function assertBusinessDate(value: unknown, path: string): string {
  const text = assertString(value, path, 10, 10);
  const match = DATE_RE.exec(text);
  if (match === null) {
    fail('VALIDATION_FAILED', `${path} must be a date (YYYY-MM-DD)`, { path });
  }
  const year = Number(match[1] ?? '');
  const month = Number(match[2] ?? '');
  const day = Number(match[3] ?? '');
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    fail('VALIDATION_FAILED', `${path} is not a real calendar date`, { path, value: text });
  }
  return text;
}

function assertDateTimeWithOffset(value: unknown, path: string): string {
  const text = assertString(value, path, 20, 64);
  if (!DATE_TIME_RE.test(text) || Number.isNaN(Date.parse(text))) {
    fail('VALIDATION_FAILED', `${path} must be an RFC3339 date-time with trailing Z or offset`, {
      path,
      value: text,
    });
  }
  return text;
}

/** document.ref 是外部引用对象；只约束其标识字段的类型，不裁剪其结构。 */
function assertDocumentRef(value: unknown, path: string): JsonObject {
  const ref = assertObject(value, path);
  const identifierKeys = ['documentId', 'refId', 'id', 'registrationId'] as const;
  for (const key of identifierKeys) {
    const candidate = ref[key];
    if (candidate === undefined) {
      continue;
    }
    if (typeof candidate !== 'string' || candidate.length === 0) {
      fail('VALIDATION_FAILED', `${path}.${key} must be a non-empty string`, {
        path: `${path}.${key}`,
      });
    }
  }
  return ref;
}

/** 从 observed 引用中取出聚合标识（uuid）。 */
function extractUuid(ref: JsonObject, path: string, candidates: readonly string[]): string {
  for (const key of candidates) {
    const value = ref[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'string' || !UUID_RE.test(value)) {
      fail('VALIDATION_FAILED', `${path}.${key} must be a uuid`, { path: `${path}.${key}` });
    }
    return value;
  }
  return fail(
    'VALIDATION_FAILED',
    `${path} must carry an aggregate identifier (${candidates.join('|')})`,
    { path },
  );
}

function readObservedVersion(ref: JsonObject, path: string): string | null {
  const candidates = ['version', 'committedVersion', 'aggregateVersion'] as const;
  for (const key of candidates) {
    const raw = ref[key];
    if (raw === undefined || raw === null) {
      continue;
    }
    const text: unknown = typeof raw === 'number' && Number.isInteger(raw) ? String(raw) : raw;
    if (typeof text !== 'string' || !VERSION_RE.test(text)) {
      fail('VALIDATION_FAILED', `${path}.${key} must match ^[1-9][0-9]{0,18}$`, {
        path: `${path}.${key}`,
      });
    }
    return text;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* handler: 入参校验                                                     */
/* ------------------------------------------------------------------ */

export interface RestoreApprovedFinancialDisposition {
  mode: FinancialDispositionMode;
  originalFinancialDocument: JsonObject | null;
  plan: JsonObject;
  bankCommandAllowed: false;
}

export interface RestoreApprovedCommand {
  schemaVersion: typeof EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION;
  expenseRef: JsonObject;
  lifecycleControlRef: JsonObject;
  businessDate: string;
  effectiveAt: string;
  reason: string;
  businessIntent: JsonObject;
  sourceContext: JsonObject;
  currentExpenseAdmission: JsonObject;
  impactPlan: JsonObject;
  idempotencyKey: string;
  approval: JsonObject;
  financialDisposition: RestoreApprovedFinancialDisposition;
  allEconomicClaimsResolved: JsonObject;
  expenseId: string;
  lifecycleControlId: string;
  baseVersion: string | null;
}

export function parseRestoreApprovedRequest(rawInput: unknown): RestoreApprovedCommand {
  if (rawInput === undefined || rawInput === null) {
    fail('INVALID_ARGUMENT', 'request body is required', { path: 'request' });
  }
  const input = assertObject(rawInput, 'request');
  assertNoUnknownKeys(input, TOP_LEVEL_KEYS, 'request');

  for (const key of TOP_LEVEL_KEYS) {
    if (input[key] === undefined) {
      fail('VALIDATION_FAILED', `request.${key} is required`, {
        path: `request.${key}`,
        missing: key,
      });
    }
  }

  if (input['schemaVersion'] !== EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION) {
    fail(
      'VALIDATION_FAILED',
      `request.schemaVersion must equal ${EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION}`,
      { path: 'request.schemaVersion', expected: EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION },
    );
  }

  const expenseRef = assertObject(input['expense'], 'request.expense');
  const expenseId = extractUuid(expenseRef, 'request.expense', [
    'expenseId',
    'entityId',
    'aggregateId',
    'id',
  ]);
  const baseVersion = readObservedVersion(expenseRef, 'request.expense');

  const lifecycleControlRef = assertObject(input['lifecycleControl'], 'request.lifecycleControl');
  const lifecycleControlId = extractUuid(lifecycleControlRef, 'request.lifecycleControl', [
    'lifecycleControlId',
    'entityId',
    'aggregateId',
    'id',
  ]);

  const rawState = lifecycleControlRef['state'];
  if (rawState !== undefined) {
    if (typeof rawState !== 'string') {
      fail('VALIDATION_FAILED', 'request.lifecycleControl.state must be a string', {
        path: 'request.lifecycleControl.state',
      });
    }
    if (!(RESTORABLE_LIFECYCLE_STATES as readonly string[]).includes(rawState)) {
      fail(
        'ILLEGAL_STATE_TRANSITION',
        `expense.restoreApproved cannot be applied from lifecycle state '${rawState}'`,
        { path: 'request.lifecycleControl.state', allowed: [...RESTORABLE_LIFECYCLE_STATES] },
      );
    }
  }

  const businessDate = assertBusinessDate(input['businessDate'], 'request.businessDate');
  const effectiveAt = assertDateTimeWithOffset(input['effectiveAt'], 'request.effectiveAt');
  const reason = assertString(input['reason'], 'request.reason', 1, 2000);
  const idempotencyKey = assertString(input['idempotencyKey'], 'request.idempotencyKey', 1, 128);

  const businessIntent = assertDocumentRef(input['businessIntent'], 'request.businessIntent');
  const sourceContext = assertDocumentRef(input['sourceContext'], 'request.sourceContext');
  const currentExpenseAdmission = assertDocumentRef(
    input['currentExpenseAdmission'],
    'request.currentExpenseAdmission',
  );
  const impactPlan = assertDocumentRef(input['impactPlan'], 'request.impactPlan');
  const approval = assertDocumentRef(input['approval'], 'request.approval');

  const allEconomicClaimsResolved = assertDocumentRef(
    input['allEconomicClaimsResolved'],
    'request.allEconomicClaimsResolved',
  );
  const claimFlags = ['resolved', 'allResolved', 'satisfied'] as const;
  for (const key of claimFlags) {
    const flag = allEconomicClaimsResolved[key];
    if (flag === undefined) {
      continue;
    }
    if (typeof flag !== 'boolean') {
      fail(
        'VALIDATION_FAILED',
        `request.allEconomicClaimsResolved.${key} must be a boolean`,
        { path: `request.allEconomicClaimsResolved.${key}` },
      );
    }
    if (flag === false) {
      fail(
        'ECONOMIC_CLAIMS_UNRESOLVED',
        'expense.restoreApproved requires all economic claims to be resolved',
        { path: `request.allEconomicClaimsResolved.${key}` },
      );
    }
  }

  const rawDisposition = input['financialDisposition'];
  const disposition = assertObject(rawDisposition, 'request.financialDisposition');
  assertNoUnknownKeys(disposition, FINANCIAL_DISPOSITION_KEYS, 'request.financialDisposition');
  for (const key of FINANCIAL_DISPOSITION_KEYS) {
    if (disposition[key] === undefined) {
      fail('VALIDATION_FAILED', `request.financialDisposition.${key} is required`, {
        path: `request.financialDisposition.${key}`,
        missing: key,
      });
    }
  }

  const rawMode = disposition['mode'];
  if (
    typeof rawMode !== 'string' ||
    !(FINANCIAL_DISPOSITION_MODES as readonly string[]).includes(rawMode)
  ) {
    fail(
      'VALIDATION_FAILED',
      `request.financialDisposition.mode must be one of ${FINANCIAL_DISPOSITION_MODES.join(', ')}`,
      { path: 'request.financialDisposition.mode', allowed: [...FINANCIAL_DISPOSITION_MODES] },
    );
  }
  const mode = rawMode as FinancialDispositionMode;

  const rawOriginal = disposition['originalFinancialDocument'];
  const originalFinancialDocument: JsonObject | null =
    rawOriginal === null
      ? null
      : assertObject(
          rawOriginal,
          'request.financialDisposition.originalFinancialDocument',
        );

  const dispositionPlan = assertDocumentRef(
    disposition['plan'],
    'request.financialDisposition.plan',
  );

  if (disposition['bankCommandAllowed'] !== false) {
    fail(
      'VALIDATION_FAILED',
      'request.financialDisposition.bankCommandAllowed must be false',
      { path: 'request.financialDisposition.bankCommandAllowed' },
    );
  }

  return {
    schemaVersion: EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION,
    expenseRef,
    lifecycleControlRef,
    businessDate,
    effectiveAt,
    reason,
    businessIntent,
    sourceContext,
    currentExpenseAdmission,
    impactPlan,
    idempotencyKey,
    approval,
    financialDisposition: {
      mode,
      originalFinancialDocument,
      plan: dispositionPlan,
      bankCommandAllowed: false,
    },
    allEconomicClaimsResolved,
    expenseId,
    lifecycleControlId,
    baseVersion,
  };
}

/* ------------------------------------------------------------------ */
/* 传输契约类型                                                         */
/* ------------------------------------------------------------------ */

export interface RestoreApprovedResult {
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

export interface RestoreApprovedResponse {
  schemaVersion: typeof EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION;
  receiptId: string;
  businessIntent: JsonObject;
  result: RestoreApprovedResult;
}

/* ------------------------------------------------------------------ */
/* repo: 幂等回执存储                                                    */
/* ------------------------------------------------------------------ */

export interface RestoreApprovedReceipt {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly response: RestoreApprovedResponse;
  readonly storedAt: string;
}

export class InMemoryRestoreApprovedRepo {
  private readonly receipts = new Map<string, RestoreApprovedReceipt>();

  find(idempotencyKey: string): RestoreApprovedReceipt | undefined {
    return this.receipts.get(idempotencyKey);
  }

  save(receipt: RestoreApprovedReceipt): RestoreApprovedReceipt {
    this.receipts.set(receipt.idempotencyKey, receipt);
    return receipt;
  }

  size(): number {
    return this.receipts.size;
  }

  clear(): void {
    this.receipts.clear();
  }
}

/* ------------------------------------------------------------------ */
/* 工具                                                                 */
/* ------------------------------------------------------------------ */

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as JsonObject;
  const keys = Object.keys(obj).sort();
  const body = keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',');
  return `{${body}}`;
}

function deterministicUuid(seed: string): string {
  const digest = createHash('sha256').update(seed).digest('hex');
  const variantNibble = ((parseInt(digest.charAt(16), 16) & 0x3) | 0x8).toString(16);
  const part1 = digest.slice(0, 8);
  const part2 = digest.slice(8, 12);
  const part3 = `5${digest.slice(13, 16)}`;
  const part4 = `${variantNibble}${digest.slice(17, 20)}`;
  const part5 = digest.slice(20, 32);
  return `${part1}-${part2}-${part3}-${part4}-${part5}`;
}

function cloneResponse(response: RestoreApprovedResponse): RestoreApprovedResponse {
  return JSON.parse(JSON.stringify(response)) as RestoreApprovedResponse;
}

function fingerprintCommand(command: RestoreApprovedCommand): string {
  const payload = {
    schemaVersion: command.schemaVersion,
    expense: command.expenseRef,
    lifecycleControl: command.lifecycleControlRef,
    businessDate: command.businessDate,
    effectiveAt: command.effectiveAt,
    reason: command.reason,
    businessIntent: command.businessIntent,
    sourceContext: command.sourceContext,
    currentExpenseAdmission: command.currentExpenseAdmission,
    impactPlan: command.impactPlan,
    approval: command.approval,
    financialDisposition: command.financialDisposition,
    allEconomicClaimsResolved: command.allEconomicClaimsResolved,
  };
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function nextCommittedVersion(baseVersion: string | null): string {
  if (baseVersion === null) {
    return '1';
  }
  const next = (BigInt(baseVersion) + BigInt(1)).toString();
  if (!VERSION_RE.test(next)) {
    fail('VALIDATION_FAILED', 'request.expense.version exceeds supported version range', {
      path: 'request.expense.version',
    });
  }
  return next;
}

function collectFinancialDocumentIds(command: RestoreApprovedCommand): string[] {
  const original = command.financialDisposition.originalFinancialDocument;
  if (original === null) {
    return [];
  }
  const candidates = ['financialDocumentId', 'documentId', 'id'] as const;
  for (const key of candidates) {
    const value = original[key];
    if (typeof value === 'string' && UUID_RE.test(value)) {
      return [value];
    }
  }
  return [];
}

/* ------------------------------------------------------------------ */
/* service: 幂等 + 回执构造                                              */
/* ------------------------------------------------------------------ */

export interface RestoreApprovedDeps {
  repo?: InMemoryRestoreApprovedRepo;
  clock?: () => Date;
}

const defaultRepo = new InMemoryRestoreApprovedRepo();
const defaultClock = (): Date => new Date();

function buildResponse(command: RestoreApprovedCommand): RestoreApprovedResponse {
  return {
    schemaVersion: EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION,
    receiptId: deterministicUuid(`receipt:${command.idempotencyKey}:${command.expenseId}`),
    businessIntent: { ...command.businessIntent },
    result: {
      expenseId: command.expenseId,
      lifecycleControlId: command.lifecycleControlId,
      lifecycleEventId: deterministicUuid(
        `lifecycle-event:restore-approved:${command.idempotencyKey}:${command.expenseId}`,
      ),
      committedVersion: nextCommittedVersion(command.baseVersion),
      replacementExpenseId: null,
      replacementConversionId: null,
      financialDocumentIds: collectFinancialDocumentIds(command),
      physicalPaymentOrRefundSent: false,
      secondCommandDispatched: false,
    },
  };
}

export function restoreApproved(
  command: RestoreApprovedCommand,
  deps: RestoreApprovedDeps = {},
): RestoreApprovedResponse {
  const repo = deps.repo ?? defaultRepo;
  const clock = deps.clock ?? defaultClock;
  const fingerprint = fingerprintCommand(command);

  const existing = repo.find(command.idempotencyKey);
  if (existing !== undefined) {
    if (existing.fingerprint !== fingerprint) {
      fail(
        'IDEMPOTENCY_KEY_REUSED',
        'idempotencyKey was already used with a different payload',
        { idempotencyKey: command.idempotencyKey },
      );
    }
    return cloneResponse(existing.response);
  }

  const response = buildResponse(command);
  repo.save({
    idempotencyKey: command.idempotencyKey,
    fingerprint,
    response: cloneResponse(response),
    storedAt: clock().toISOString(),
  });
  return response;
}

/* ------------------------------------------------------------------ */
/* handler 入口                                                          */
/* ------------------------------------------------------------------ */

export async function handleRestoreApproved(
  rawInput: unknown,
  deps: RestoreApprovedDeps = {},
): Promise<RestoreApprovedResponse> {
  const command = parseRestoreApprovedRequest(rawInput);
  return restoreApproved(command, deps);
}

export const expenseRestoreApprovedHandler = {
  api: EXPENSE_RESTORE_APPROVED_API,
  schemaVersion: EXPENSE_RESTORE_APPROVED_SCHEMA_VERSION,
  handle: handleRestoreApproved,
} as const;
