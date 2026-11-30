import { randomUUID } from 'node:crypto';

export type QuoteStatus = 'draft';

export interface QuoteLineInput {
  skuId: string;
  quantity: number;
  unitPrice: number;
  currency: string;
}

export interface CreateDraftRequest {
  tenantId: string;
  customerId: string;
  currency: string;
  validUntil?: string;
  lines: QuoteLineInput[];
  idempotencyKey: string;
  createdBy: string;
}

export interface QuoteLine {
  lineId: string;
  skuId: string;
  quantity: number;
  unitPrice: number;
  amount: number;
  currency: string;
}

export interface QuoteDraft {
  quoteId: string;
  tenantId: string;
  customerId: string;
  status: QuoteStatus;
  currency: string;
  validUntil: string | null;
  lines: QuoteLine[];
  totalAmount: number;
  idempotencyKey: string;
  createdBy: string;
  createdAt: string;
  version: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_QUANTITY'
  | 'INVALID_PRICE'
  | 'CURRENCY_MISMATCH'
  | 'EMPTY_LINES'
  | 'DUPLICATE_SKU'
  | 'INVALID_DATE'
  | 'CONFLICT_IDEMPOTENCY';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  field?: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface QuoteRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<QuoteDraft | null>;
  insert(draft: QuoteDraft): Promise<void>;
}

export class InMemoryQuoteRepo implements QuoteRepo {
  private readonly byIdem = new Map<string, QuoteDraft>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<QuoteDraft | null> {
    const found = this.byIdem.get(this.key(tenantId, idempotencyKey));
    return found ? cloneDraft(found) : null;
  }

  async insert(draft: QuoteDraft): Promise<void> {
    const k = this.key(draft.tenantId, draft.idempotencyKey);
    if (this.byIdem.has(k)) {
      throw new Error('DUPLICATE_IDEMPOTENCY_KEY');
    }
    this.byIdem.set(k, cloneDraft(draft));
  }
}

function cloneDraft(d: QuoteDraft): QuoteDraft {
  return {
    ...d,
    lines: d.lines.map((l) => ({ ...l })),
  };
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2}))?$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export interface CreateDraftDeps {
  repo: QuoteRepo;
  now?: () => Date;
  newId?: () => string;
}

export function validateCreateDraftRequest(input: unknown): HandlerResult<CreateDraftRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  for (const field of ['tenantId', 'customerId', 'currency', 'idempotencyKey', 'createdBy'] as const) {
    if (!isNonEmptyString(raw[field])) {
      return { ok: false, error: { code: 'MISSING_FIELD', message: `${field} is required`, field } };
    }
  }

  const tenantId = raw['tenantId'] as string;
  const customerId = raw['customerId'] as string;
  const currency = raw['currency'] as string;
  const idempotencyKey = raw['idempotencyKey'] as string;
  const createdBy = raw['createdBy'] as string;

  if (!CURRENCY_RE.test(currency)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'currency must be ISO-4217 3-letter code', field: 'currency' } };
  }

  let validUntil: string | undefined;
  if (raw['validUntil'] !== undefined && raw['validUntil'] !== null) {
    if (!isNonEmptyString(raw['validUntil']) || !ISO_DATE_RE.test(raw['validUntil'])) {
      return { ok: false, error: { code: 'INVALID_DATE', message: 'validUntil must be ISO date/datetime', field: 'validUntil' } };
    }
    validUntil = raw['validUntil'];
  }

  const rawLines = raw['lines'];
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    return { ok: false, error: { code: 'EMPTY_LINES', message: 'lines must be a non-empty array', field: 'lines' } };
  }

  const seen = new Set<string>();
  const lines: QuoteLineInput[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const item = rawLines[i];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `lines[${i}] must be an object`, field: `lines[${i}]` } };
    }
    const l = item as Record<string, unknown>;
    if (!isNonEmptyString(l['skuId'])) {
      return { ok: false, error: { code: 'MISSING_FIELD', message: `lines[${i}].skuId is required`, field: `lines[${i}].skuId` } };
    }
    const skuId = l['skuId'] as string;
    if (seen.has(skuId)) {
      return { ok: false, error: { code: 'DUPLICATE_SKU', message: `duplicate skuId ${skuId}`, field: `lines[${i}].skuId` } };
    }
    seen.add(skuId);

    if (!isFiniteNumber(l['quantity']) || l['quantity'] <= 0 || !Number.isInteger(l['quantity'])) {
      return { ok: false, error: { code: 'INVALID_QUANTITY', message: `lines[${i}].quantity must be a positive integer`, field: `lines[${i}].quantity` } };
    }
    if (!isFiniteNumber(l['unitPrice']) || l['unitPrice'] < 0) {
      return { ok: false, error: { code: 'INVALID_PRICE', message: `lines[${i}].unitPrice must be >= 0`, field: `lines[${i}].unitPrice` } };
    }
    const lineCurrency = l['currency'] === undefined ? currency : l['currency'];
    if (!isNonEmptyString(lineCurrency) || !CURRENCY_RE.test(lineCurrency)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: `lines[${i}].currency invalid`, field: `lines[${i}].currency` } };
    }
    if (lineCurrency !== currency) {
      return { ok: false, error: { code: 'CURRENCY_MISMATCH', message: `lines[${i}].currency must equal quote currency`, field: `lines[${i}].currency` } };
    }

    lines.push({
      skuId,
      quantity: l['quantity'] as number,
      unitPrice: l['unitPrice'] as number,
      currency: lineCurrency,
    });
  }

  const req: CreateDraftRequest = {
    tenantId,
    customerId,
    currency,
    lines,
    idempotencyKey,
    createdBy,
  };
  if (validUntil !== undefined) {
    req.validUntil = validUntil;
  }
  return { ok: true, data: req };
}

export function buildDraft(req: CreateDraftRequest, now: Date, newId: () => string): QuoteDraft {
  const lines: QuoteLine[] = req.lines.map((l) => ({
    lineId: newId(),
    skuId: l.skuId,
    quantity: l.quantity,
    unitPrice: l.unitPrice,
    amount: round2(l.quantity * l.unitPrice),
    currency: l.currency,
  }));
  const totalAmount = round2(lines.reduce((acc, l) => acc + l.amount, 0));
  return {
    quoteId: newId(),
    tenantId: req.tenantId,
    customerId: req.customerId,
    status: 'draft',
    currency: req.currency,
    validUntil: req.validUntil ?? null,
    lines,
    totalAmount,
    idempotencyKey: req.idempotencyKey,
    createdBy: req.createdBy,
    createdAt: now.toISOString(),
    version: 1,
  };
}

export async function createDraft(
  input: unknown,
  deps: CreateDraftDeps,
): Promise<HandlerResult<QuoteDraft>> {
  const validated = validateCreateDraftRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.data;

  const existing = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
  if (existing) {
    return { ok: true, data: existing };
  }

  const now = (deps.now ?? (() => new Date()))();
  const newId = deps.newId ?? (() => randomUUID());
  const draft = buildDraft(req, now, newId);

  try {
    await deps.repo.insert(draft);
  } catch (err) {
    if (err instanceof Error && err.message === 'DUPLICATE_IDEMPOTENCY_KEY') {
      const raced = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
      if (raced) {
        return { ok: true, data: raced };
      }
      return { ok: false, error: { code: 'CONFLICT_IDEMPOTENCY', message: 'concurrent idempotency conflict' } };
    }
    throw err;
  }

  return { ok: true, data: draft };
}

export const quoteCreateDraftHandler = {
  apiId: 'quote.createDraft',
  handle: createDraft,
};
