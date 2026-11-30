import { randomUUID } from 'node:crypto';

export type ExpenseDraftStatus = 'draft';

export interface ExpenseDraftLineInput {
  categoryCode: string;
  amountCents: number;
  currency: string;
  description?: string;
}

export interface CreateExpenseDraftRequest {
  tenantId: string;
  employeeId: string;
  requestId: string;
  title: string;
  lines: ExpenseDraftLineInput[];
  note?: string;
}

export interface ExpenseDraftLine {
  lineId: string;
  categoryCode: string;
  amountCents: number;
  currency: string;
  description: string | null;
}

export interface ExpenseDraft {
  draftId: string;
  tenantId: string;
  employeeId: string;
  requestId: string;
  title: string;
  status: ExpenseDraftStatus;
  totalAmountCents: number;
  currency: string;
  note: string | null;
  lines: ExpenseDraftLine[];
  createdAt: string;
}

export interface CreateExpenseDraftResponse {
  draft: ExpenseDraft;
  idempotentReplay: boolean;
}

export type ExpenseErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_AMOUNT'
  | 'INVALID_CURRENCY'
  | 'EMPTY_LINES'
  | 'IDEMPOTENCY_CONFLICT';

export interface ExpenseError {
  code: ExpenseErrorCode;
  message: string;
  field?: string;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ExpenseError };

export interface ExpenseDraftRepo {
  findByIdempotencyKey(tenantId: string, requestId: string): Promise<ExpenseDraft | null>;
  save(draft: ExpenseDraft): Promise<void>;
}

export class InMemoryExpenseDraftRepo implements ExpenseDraftRepo {
  private readonly byKey = new Map<string, ExpenseDraft>();

  private key(tenantId: string, requestId: string): string {
    return `${tenantId}::${requestId}`;
  }

  async findByIdempotencyKey(tenantId: string, requestId: string): Promise<ExpenseDraft | null> {
    return this.byKey.get(this.key(tenantId, requestId)) ?? null;
  }

  async save(draft: ExpenseDraft): Promise<void> {
    this.byKey.set(this.key(draft.tenantId, draft.requestId), draft);
  }
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const MAX_LINES = 200;
const MAX_AMOUNT_CENTS = 1_000_000_000_00;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(code: ExpenseErrorCode, message: string, field?: string): HandlerResult<never> {
  const error: ExpenseError = field === undefined ? { code, message } : { code, message, field };
  return { ok: false, error };
}

function validateLine(raw: unknown, index: number): HandlerResult<ExpenseDraftLineInput> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', `lines[${index}] must be an object`, `lines[${index}]`);
  }
  const categoryCode = raw['categoryCode'];
  if (!isNonEmptyString(categoryCode)) {
    return fail('MISSING_FIELD', `lines[${index}].categoryCode is required`, `lines[${index}].categoryCode`);
  }
  const amountCents = raw['amountCents'];
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
    return fail('INVALID_AMOUNT', `lines[${index}].amountCents must be a positive integer`, `lines[${index}].amountCents`);
  }
  if (amountCents > MAX_AMOUNT_CENTS) {
    return fail('INVALID_AMOUNT', `lines[${index}].amountCents exceeds limit`, `lines[${index}].amountCents`);
  }
  const currency = raw['currency'];
  if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) {
    return fail('INVALID_CURRENCY', `lines[${index}].currency must be ISO-4217 code`, `lines[${index}].currency`);
  }
  const description = raw['description'];
  if (description !== undefined && typeof description !== 'string') {
    return fail('INVALID_ARGUMENT', `lines[${index}].description must be a string`, `lines[${index}].description`);
  }
  const line: ExpenseDraftLineInput = {
    categoryCode: categoryCode.trim(),
    amountCents,
    currency,
  };
  if (typeof description === 'string') {
    line.description = description;
  }
  return { ok: true, value: line };
}

export function validateCreateExpenseDraftRequest(raw: unknown): HandlerResult<CreateExpenseDraftRequest> {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const tenantId = raw['tenantId'];
  if (!isNonEmptyString(tenantId)) {
    return fail('MISSING_FIELD', 'tenantId is required', 'tenantId');
  }
  const employeeId = raw['employeeId'];
  if (!isNonEmptyString(employeeId)) {
    return fail('MISSING_FIELD', 'employeeId is required', 'employeeId');
  }
  const requestId = raw['requestId'];
  if (!isNonEmptyString(requestId)) {
    return fail('MISSING_FIELD', 'requestId is required', 'requestId');
  }
  const title = raw['title'];
  if (!isNonEmptyString(title)) {
    return fail('MISSING_FIELD', 'title is required', 'title');
  }
  const rawLines = raw['lines'];
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    return fail('EMPTY_LINES', 'lines must be a non-empty array', 'lines');
  }
  if (rawLines.length > MAX_LINES) {
    return fail('INVALID_ARGUMENT', `lines must not exceed ${MAX_LINES} entries`, 'lines');
  }
  const lines: ExpenseDraftLineInput[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const parsed = validateLine(rawLines[i], i);
    if (!parsed.ok) {
      return parsed;
    }
    lines.push(parsed.value);
  }
  const note = raw['note'];
  if (note !== undefined && typeof note !== 'string') {
    return fail('INVALID_ARGUMENT', 'note must be a string', 'note');
  }
  const req: CreateExpenseDraftRequest = {
    tenantId: tenantId.trim(),
    employeeId: employeeId.trim(),
    requestId: requestId.trim(),
    title: title.trim(),
    lines,
  };
  if (typeof note === 'string') {
    req.note = note;
  }
  return { ok: true, value: req };
}

export class ExpenseCreateDraftService {
  constructor(private readonly repo: ExpenseDraftRepo) {}

  async createDraft(req: CreateExpenseDraftRequest): Promise<HandlerResult<CreateExpenseDraftResponse>> {
    const existing = await this.repo.findByIdempotencyKey(req.tenantId, req.requestId);
    if (existing !== null) {
      return { ok: true, value: { draft: existing, idempotentReplay: true } };
    }
    const currencies = new Set(req.lines.map((l) => l.currency));
    if (currencies.size !== 1) {
      return fail('INVALID_CURRENCY', 'all lines must share the same currency', 'lines');
    }
    const currency = req.lines[0]?.currency ?? '';
    const totalAmountCents = req.lines.reduce((sum, l) => sum + l.amountCents, 0);
    const lines: ExpenseDraftLine[] = req.lines.map((l) => ({
      lineId: randomUUID(),
      categoryCode: l.categoryCode,
      amountCents: l.amountCents,
      currency: l.currency,
      description: l.description ?? null,
    }));
    const draft: ExpenseDraft = {
      draftId: randomUUID(),
      tenantId: req.tenantId,
      employeeId: req.employeeId,
      requestId: req.requestId,
      title: req.title,
      status: 'draft',
      totalAmountCents,
      currency,
      note: req.note ?? null,
      lines,
      createdAt: new Date().toISOString(),
    };
    await this.repo.save(draft);
    return { ok: true, value: { draft, idempotentReplay: false } };
  }
}

export interface HandlerDeps {
  repo?: ExpenseDraftRepo;
}

export function createExpenseCreateDraftHandler(deps: HandlerDeps = {}) {
  const repo = deps.repo ?? new InMemoryExpenseDraftRepo();
  const service = new ExpenseCreateDraftService(repo);
  return async function handler(raw: unknown): Promise<HandlerResult<CreateExpenseDraftResponse>> {
    const validated = validateCreateExpenseDraftRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    return service.createDraft(validated.value);
  };
}

export const expenseCreateDraftHandler = createExpenseCreateDraftHandler();
