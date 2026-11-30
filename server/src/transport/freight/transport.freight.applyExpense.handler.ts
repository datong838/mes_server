import { randomUUID } from 'node:crypto';

export type ResultKind = 'applied' | 'duplicate';

export interface ExpenseItem {
  category: string;
  amount: number;
  currency: string;
}

export interface ApplyExpenseRequest {
  draftId: string;
  idempotencyKey: string;
  expenseItems: ExpenseItem[];
  remark?: string;
}

export interface ApplyExpenseResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  draftId: string;
  totalAmount: number;
  currency: string;
  appliedAt: string;
}

export interface ErrorResponse {
  ok: false;
  code: string;
  message: string;
  details?: unknown;
}

export type HandlerResponse = ApplyExpenseResponse | ErrorResponse;

export interface HandlerRequest {
  body: unknown;
}

type DraftStatus = 'draft' | 'submitted';

interface DraftRecord {
  draftId: string;
  status: DraftStatus;
}

interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  draftId: string;
  totalAmount: number;
  currency: string;
  appliedAt: string;
}

const drafts = new Map<string, DraftRecord>();
const receiptsByIdempotencyKey = new Map<string, ReceiptRecord>();

export function seedDraft(draftId: string, status: DraftStatus = 'draft'): void {
  drafts.set(draftId, { draftId, status });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorResponse(code: string, message: string, details?: unknown): ErrorResponse {
  const resp: ErrorResponse = { ok: false, code, message };
  if (details !== undefined) {
    resp.details = details;
  }
  return resp;
}

interface ValidationSuccess {
  ok: true;
  value: ApplyExpenseRequest;
}

interface ValidationFailure {
  ok: false;
  error: ErrorResponse;
}

type ValidationResult = ValidationSuccess | ValidationFailure;

function validateExpenseItems(raw: unknown): { ok: true; items: ExpenseItem[] } | { ok: false; error: ErrorResponse } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: errorResponse('INVALID_EXPENSE_ITEMS', 'expenseItems must be an array') };
  }
  if (raw.length === 0) {
    return { ok: false, error: errorResponse('EMPTY_EXPENSE_ITEMS', 'expenseItems must not be empty') };
  }
  const items: ExpenseItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry: unknown = raw[i];
    if (!isPlainObject(entry)) {
      return {
        ok: false,
        error: errorResponse('INVALID_EXPENSE_ITEM', `expenseItems[${i}] must be an object`, { index: i }),
      };
    }
    const category = entry['category'];
    const amount = entry['amount'];
    const currency = entry['currency'];
    if (!isNonEmptyString(category)) {
      return {
        ok: false,
        error: errorResponse('INVALID_EXPENSE_ITEM', `expenseItems[${i}].category must be a non-empty string`, {
          index: i,
        }),
      };
    }
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return {
        ok: false,
        error: errorResponse('INVALID_EXPENSE_ITEM', `expenseItems[${i}].amount must be a positive number`, {
          index: i,
        }),
      };
    }
    if (!isNonEmptyString(currency)) {
      return {
        ok: false,
        error: errorResponse('INVALID_EXPENSE_ITEM', `expenseItems[${i}].currency must be a non-empty string`, {
          index: i,
        }),
      };
    }
    items.push({ category, amount, currency });
  }
  return { ok: true, items };
}

function validateBody(body: unknown): ValidationResult {
  if (!isPlainObject(body)) {
    return { ok: false, error: errorResponse('INVALID_BODY', 'request body must be an object') };
  }
  const draftId = body['draftId'];
  const idempotencyKey = body['idempotencyKey'];
  const remark = body['remark'];

  if (!isNonEmptyString(draftId)) {
    return { ok: false, error: errorResponse('INVALID_DRAFT_ID', 'draftId must be a non-empty string') };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return {
      ok: false,
      error: errorResponse('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey must be a non-empty string'),
    };
  }
  if (remark !== undefined && typeof remark !== 'string') {
    return { ok: false, error: errorResponse('INVALID_REMARK', 'remark must be a string when provided') };
  }

  const itemsResult = validateExpenseItems(body['expenseItems']);
  if (!itemsResult.ok) {
    return { ok: false, error: itemsResult.error };
  }

  const value: ApplyExpenseRequest = {
    draftId,
    idempotencyKey,
    expenseItems: itemsResult.items,
  };
  if (typeof remark === 'string') {
    value.remark = remark;
  }
  return { ok: true, value };
}

function resolveCurrency(items: ExpenseItem[]): { ok: true; currency: string } | { ok: false; error: ErrorResponse } {
  const first = items[0];
  if (first === undefined) {
    return { ok: false, error: errorResponse('EMPTY_EXPENSE_ITEMS', 'expenseItems must not be empty') };
  }
  const currency = first.currency;
  for (const item of items) {
    if (item.currency !== currency) {
      return {
        ok: false,
        error: errorResponse('CURRENCY_MISMATCH', 'all expenseItems must share the same currency', {
          expected: currency,
          actual: item.currency,
        }),
      };
    }
  }
  return { ok: true, currency };
}

function roundAmount(value: number): number {
  return Math.round(value * 100) / 100;
}

export function handler(req: HandlerRequest): HandlerResponse {
  if (req === null || typeof req !== 'object') {
    return errorResponse('INVALID_REQUEST', 'request must be an object');
  }

  const validated = validateBody(req.body);
  if (!validated.ok) {
    return validated.error;
  }
  const request = validated.value;

  const existing = receiptsByIdempotencyKey.get(request.idempotencyKey);
  if (existing !== undefined) {
    const duplicate: ApplyExpenseResponse = {
      receiptId: existing.receiptId,
      idempotencyKey: existing.idempotencyKey,
      resultKind: 'duplicate',
      draftId: existing.draftId,
      totalAmount: existing.totalAmount,
      currency: existing.currency,
      appliedAt: existing.appliedAt,
    };
    return duplicate;
  }

  const draft = drafts.get(request.draftId);
  if (draft === undefined) {
    return errorResponse('DRAFT_NOT_FOUND', `draft ${request.draftId} not found`, { draftId: request.draftId });
  }
  if (draft.status !== 'draft') {
    return errorResponse('DRAFT_NOT_EDITABLE', `draft ${request.draftId} is not in draft status`, {
      draftId: request.draftId,
      status: draft.status,
    });
  }

  const currencyResult = resolveCurrency(request.expenseItems);
  if (!currencyResult.ok) {
    return currencyResult.error;
  }

  let total = 0;
  for (const item of request.expenseItems) {
    total += item.amount;
  }
  const totalAmount = roundAmount(total);
  const appliedAt = new Date().toISOString();
  const receiptId = randomUUID();

  const receipt: ReceiptRecord = {
    receiptId,
    idempotencyKey: request.idempotencyKey,
    draftId: request.draftId,
    totalAmount,
    currency: currencyResult.currency,
    appliedAt,
  };
  receiptsByIdempotencyKey.set(request.idempotencyKey, receipt);
  drafts.set(request.draftId, { draftId: request.draftId, status: 'submitted' });

  const response: ApplyExpenseResponse = {
    receiptId,
    idempotencyKey: request.idempotencyKey,
    resultKind: 'applied',
    draftId: request.draftId,
    totalAmount,
    currency: currencyResult.currency,
    appliedAt,
  };
  return response;
}

export default handler;
