import { randomUUID } from 'node:crypto';

export interface QuotationRevisionLine {
  lineNo: number;
  itemCode: string;
  quantity: number;
  unitPrice: number;
  currency: string;
}

export interface AppendQuotationRevisionRequest {
  supplierId: string;
  quotationId: string;
  revisionNo: number;
  reason: string;
  lines: QuotationRevisionLine[];
  idempotencyKey: string;
}

export interface QuotationRevisionRecord {
  revisionId: string;
  supplierId: string;
  quotationId: string;
  revisionNo: number;
  reason: string;
  lines: QuotationRevisionLine[];
  totalAmount: number;
  createdAt: string;
}

export interface AppendQuotationRevisionResponse {
  revisionId: string;
  supplierId: string;
  quotationId: string;
  revisionNo: number;
  totalAmount: number;
  createdAt: string;
  duplicated: boolean;
}

export type SupplierErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface SupplierError {
  code: SupplierErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: SupplierError };

export function isSupplierError<T>(v: T | SupplierError): v is SupplierError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

export interface QuotationRepo {
  findQuotation(supplierId: string, quotationId: string): Promise<{ supplierId: string; quotationId: string } | null>;
  findRevisionByKey(idempotencyKey: string): Promise<QuotationRevisionRecord | null>;
  insertRevision(record: QuotationRevisionRecord, idempotencyKey: string): Promise<void>;
}

export interface HandlerDeps {
  repo: QuotationRepo;
  newId?: () => string;
  now?: () => Date;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateLine(raw: unknown, index: number): SupplierError | QuotationRevisionLine {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}] must be an object` };
  }
  const line = raw as Record<string, unknown>;
  if (!isFiniteNumber(line.lineNo) || !Number.isInteger(line.lineNo) || line.lineNo <= 0) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].lineNo must be a positive integer` };
  }
  if (!isNonEmptyString(line.itemCode)) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].itemCode must be a non-empty string` };
  }
  if (!isFiniteNumber(line.quantity) || line.quantity <= 0) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].quantity must be a positive number` };
  }
  if (!isFiniteNumber(line.unitPrice) || line.unitPrice < 0) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].unitPrice must be a non-negative number` };
  }
  if (!isNonEmptyString(line.currency)) {
    return { code: 'INVALID_ARGUMENT', message: `lines[${index}].currency must be a non-empty string` };
  }
  return {
    lineNo: line.lineNo,
    itemCode: line.itemCode,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    currency: line.currency,
  };
}

export function validateRequest(
  raw: unknown,
): HandlerResult<AppendQuotationRevisionRequest> {
  if (raw == null || typeof raw !== 'object') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const body = raw as Record<string, unknown>;
  if (!isNonEmptyString(body.supplierId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'supplierId is required' } };
  }
  if (!isNonEmptyString(body.quotationId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'quotationId is required' } };
  }
  if (!isFiniteNumber(body.revisionNo) || !Number.isInteger(body.revisionNo) || body.revisionNo <= 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'revisionNo must be a positive integer' } };
  }
  if (!isNonEmptyString(body.reason)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'reason is required' } };
  }
  if (!isNonEmptyString(body.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' } };
  }
  if (!Array.isArray(body.lines) || body.lines.length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' } };
  }
  const lines: QuotationRevisionLine[] = [];
  for (let i = 0; i < body.lines.length; i += 1) {
    const parsed = validateLine(body.lines[i], i);
    if (isSupplierError(parsed)) {
      return { ok: false, error: parsed };
    }
    lines.push(parsed);
  }
  return {
    ok: true,
    value: {
      supplierId: body.supplierId,
      quotationId: body.quotationId,
      revisionNo: body.revisionNo,
      reason: body.reason,
      lines,
      idempotencyKey: body.idempotencyKey,
    },
  };
}

export function computeTotal(lines: QuotationRevisionLine[]): number {
  let total = 0;
  for (const line of lines) {
    total += line.quantity * line.unitPrice;
  }
  return Math.round(total * 100) / 100;
}

export async function appendQuotationRevision(
  raw: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<AppendQuotationRevisionResponse>> {
  const validated = validateRequest(raw);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  try {
    const existing = await deps.repo.findRevisionByKey(req.idempotencyKey);
    if (existing !== null) {
      return {
        ok: true,
        value: {
          revisionId: existing.revisionId,
          supplierId: existing.supplierId,
          quotationId: existing.quotationId,
          revisionNo: existing.revisionNo,
          totalAmount: existing.totalAmount,
          createdAt: existing.createdAt,
          duplicated: true,
        },
      };
    }

    const quotation = await deps.repo.findQuotation(req.supplierId, req.quotationId);
    if (quotation === null) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `quotation ${req.quotationId} not found for supplier ${req.supplierId}`,
        },
      };
    }

    const totalAmount = computeTotal(req.lines);
    const record: QuotationRevisionRecord = {
      revisionId: newId(),
      supplierId: req.supplierId,
      quotationId: req.quotationId,
      revisionNo: req.revisionNo,
      reason: req.reason,
      lines: req.lines,
      totalAmount,
      createdAt: now().toISOString(),
    };

    await deps.repo.insertRevision(record, req.idempotencyKey);

    return {
      ok: true,
      value: {
        revisionId: record.revisionId,
        supplierId: record.supplierId,
        quotationId: record.quotationId,
        revisionNo: record.revisionNo,
        totalAmount: record.totalAmount,
        createdAt: record.createdAt,
        duplicated: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export function createInMemoryQuotationRepo(): QuotationRepo {
  const quotations = new Map<string, { supplierId: string; quotationId: string }>();
  const revisions = new Map<string, QuotationRevisionRecord>();
  const byKey = new Map<string, string>();
  return {
    async findQuotation(supplierId: string, quotationId: string) {
      const key = `${supplierId}::${quotationId}`;
      return quotations.get(key) ?? null;
    },
    async findRevisionByKey(idempotencyKey: string) {
      const id = byKey.get(idempotencyKey);
      if (id === undefined) {
        return null;
      }
      return revisions.get(id) ?? null;
    },
    async insertRevision(record: QuotationRevisionRecord, idempotencyKey: string) {
      revisions.set(record.revisionId, record);
      byKey.set(idempotencyKey, record.revisionId);
    },
  };
}

export function seedQuotation(
  repo: QuotationRepo,
  supplierId: string,
  quotationId: string,
): void {
  const target = repo as unknown as {
    __seed?: (s: string, q: string) => void;
  };
  if (typeof target.__seed === 'function') {
    target.__seed(supplierId, quotationId);
  }
}
