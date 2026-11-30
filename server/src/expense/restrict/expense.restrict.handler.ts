import { randomUUID } from 'node:crypto';

/**
 * expense.restrict
 *
 * 费用限制（restrict）规则：对某笔费用/某类费用施加限制（如禁止报销、限额、需审批）。
 * 分层：handler（入参校验 + 编排） / service（业务） / repo（数据访问）合并在本文件。
 * 冻结契约未提供 schema 文件，字段按接口约定实现，保持稳定可扩展。
 */

export type ExpenseRestrictScope = 'expense' | 'category' | 'employee';
export type ExpenseRestrictKind = 'block' | 'cap' | 'require_approval';

export interface ExpenseRestrictRequest {
  tenantId: string;
  scope: ExpenseRestrictScope;
  scopeId: string;
  kind: ExpenseRestrictKind;
  /** cap 类型必填，单位分；其它类型忽略 */
  capAmountCents?: number;
  reason?: string;
  /** 幂等键：同一 tenant + idempotencyKey 重复提交返回首次结果 */
  idempotencyKey: string;
}

export interface ExpenseRestrictRecord {
  id: string;
  tenantId: string;
  scope: ExpenseRestrictScope;
  scopeId: string;
  kind: ExpenseRestrictKind;
  capAmountCents: number | null;
  reason: string | null;
  idempotencyKey: string;
  createdAt: string;
}

export interface ExpenseRestrictResponse {
  ok: true;
  restrict: ExpenseRestrictRecord;
  /** true 表示命中幂等键，返回的是已存在记录 */
  idempotentReplay: boolean;
}

export type ExpenseRestrictErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_SCOPE'
  | 'INVALID_KIND'
  | 'INVALID_CAP_AMOUNT'
  | 'CONFLICT_IDEMPOTENCY'
  | 'INTERNAL';

export interface ExpenseRestrictError {
  ok: false;
  code: ExpenseRestrictErrorCode;
  message: string;
}

export type ExpenseRestrictResult = ExpenseRestrictResponse | ExpenseRestrictError;

export function isExpenseRestrictError<T>(v: T | ExpenseRestrictError): v is ExpenseRestrictError {
  return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === false;
}

/* ------------------------------------------------------------------ */
/* repo                                                                */
/* ------------------------------------------------------------------ */

export interface ExpenseRestrictRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<ExpenseRestrictRecord | null>;
  insert(record: ExpenseRestrictRecord): Promise<ExpenseRestrictRecord>;
}

export function createInMemoryExpenseRestrictRepo(): ExpenseRestrictRepo {
  const byKey = new Map<string, ExpenseRestrictRecord>();
  const keyOf = (tenantId: string, idempotencyKey: string): string => `${tenantId}\u0000${idempotencyKey}`;
  return {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return byKey.get(keyOf(tenantId, idempotencyKey)) ?? null;
    },
    async insert(record) {
      const k = keyOf(record.tenantId, record.idempotencyKey);
      const existing = byKey.get(k);
      if (existing) return existing;
      byKey.set(k, record);
      return record;
    },
  };
}

/* ------------------------------------------------------------------ */
/* deps                                                                */
/* ------------------------------------------------------------------ */

export interface ExpenseRestrictDeps {
  repo: ExpenseRestrictRepo;
  newId?: () => string;
  now?: () => Date;
}

/* ------------------------------------------------------------------ */
/* validation                                                          */
/* ------------------------------------------------------------------ */

const SCOPES: readonly ExpenseRestrictScope[] = ['expense', 'category', 'employee'];
const KINDS: readonly ExpenseRestrictKind[] = ['block', 'cap', 'require_approval'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isScope(v: unknown): v is ExpenseRestrictScope {
  return typeof v === 'string' && (SCOPES as readonly string[]).includes(v);
}

function isKind(v: unknown): v is ExpenseRestrictKind {
  return typeof v === 'string' && (KINDS as readonly string[]).includes(v);
}

function fail(code: ExpenseRestrictErrorCode, message: string): ExpenseRestrictError {
  return { ok: false, code, message };
}

interface NormalizedInput {
  tenantId: string;
  scope: ExpenseRestrictScope;
  scopeId: string;
  kind: ExpenseRestrictKind;
  capAmountCents: number | null;
  reason: string | null;
  idempotencyKey: string;
}

function validate(input: ExpenseRestrictRequest): NormalizedInput | ExpenseRestrictError {
  if (input == null || typeof input !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  if (!isNonEmptyString(input.tenantId)) {
    return fail('MISSING_FIELD', 'tenantId is required');
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    return fail('MISSING_FIELD', 'idempotencyKey is required');
  }
  if (!isNonEmptyString(input.scopeId)) {
    return fail('MISSING_FIELD', 'scopeId is required');
  }
  if (!isScope(input.scope)) {
    return fail('INVALID_SCOPE', `scope must be one of ${SCOPES.join(', ')}`);
  }
  if (!isKind(input.kind)) {
    return fail('INVALID_KIND', `kind must be one of ${KINDS.join(', ')}`);
  }

  let capAmountCents: number | null = null;
  if (input.kind === 'cap') {
    const raw = input.capAmountCents;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
      return fail('INVALID_CAP_AMOUNT', 'capAmountCents must be a positive integer for kind=cap');
    }
    capAmountCents = raw;
  } else if (input.capAmountCents != null) {
    if (
      typeof input.capAmountCents !== 'number' ||
      !Number.isFinite(input.capAmountCents) ||
      !Number.isInteger(input.capAmountCents) ||
      input.capAmountCents <= 0
    ) {
      return fail('INVALID_CAP_AMOUNT', 'capAmountCents must be a positive integer when provided');
    }
    capAmountCents = input.capAmountCents;
  }

  let reason: string | null = null;
  if (input.reason != null) {
    if (typeof input.reason !== 'string') {
      return fail('INVALID_ARGUMENT', 'reason must be a string');
    }
    const trimmed = input.reason.trim();
    reason = trimmed.length > 0 ? trimmed : null;
  }

  return {
    tenantId: input.tenantId.trim(),
    scope: input.scope,
    scopeId: input.scopeId.trim(),
    kind: input.kind,
    capAmountCents,
    reason,
    idempotencyKey: input.idempotencyKey.trim(),
  };
}

/* ------------------------------------------------------------------ */
/* service                                                             */
/* ------------------------------------------------------------------ */

export async function restrictExpense(
  input: ExpenseRestrictRequest,
  deps: ExpenseRestrictDeps,
): Promise<ExpenseRestrictResult> {
  const normalized = validate(input);
  if (isExpenseRestrictError(normalized)) {
    return normalized;
  }

  try {
    const existing = await deps.repo.findByIdempotencyKey(normalized.tenantId, normalized.idempotencyKey);
    if (existing) {
      return { ok: true, restrict: existing, idempotentReplay: true };
    }

    const newId = deps.newId ?? randomUUID;
    const now = deps.now ?? (() => new Date());
    const record: ExpenseRestrictRecord = {
      id: newId(),
      tenantId: normalized.tenantId,
      scope: normalized.scope,
      scopeId: normalized.scopeId,
      kind: normalized.kind,
      capAmountCents: normalized.capAmountCents,
      reason: normalized.reason,
      idempotencyKey: normalized.idempotencyKey,
      createdAt: now().toISOString(),
    };

    const inserted = await deps.repo.insert(record);
    const replay = inserted.id !== record.id;
    return { ok: true, restrict: inserted, idempotentReplay: replay };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL', message);
  }
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export interface ExpenseRestrictHandler {
  (input: ExpenseRestrictRequest): Promise<ExpenseRestrictResult>;
}

export function createExpenseRestrictHandler(deps: ExpenseRestrictDeps): ExpenseRestrictHandler {
  return async (input: ExpenseRestrictRequest): Promise<ExpenseRestrictResult> => {
    return restrictExpense(input, deps);
  };
}
