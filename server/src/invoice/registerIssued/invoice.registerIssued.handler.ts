import { randomUUID } from 'node:crypto';

export type InvoiceStatus = 'ISSUED';

export interface RegisterIssuedRequest {
  tenantId: string;
  invoiceNo: string;
  orderId: string;
  amountCents: number;
  currency: string;
  issuedAt: string;
  idempotencyKey: string;
}

export interface RegisterIssuedResponse {
  invoiceId: string;
  tenantId: string;
  invoiceNo: string;
  orderId: string;
  amountCents: number;
  currency: string;
  issuedAt: string;
  status: InvoiceStatus;
  createdAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVOICE_NO_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface InvoiceRecord {
  invoiceId: string;
  tenantId: string;
  invoiceNo: string;
  orderId: string;
  amountCents: number;
  currency: string;
  issuedAt: string;
  status: InvoiceStatus;
  createdAt: string;
  idempotencyKey: string;
}

export interface InvoiceRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<InvoiceRecord | null>;
  findByInvoiceNo(tenantId: string, invoiceNo: string): Promise<InvoiceRecord | null>;
  insert(record: InvoiceRecord): Promise<void>;
}

export class InMemoryInvoiceRepo implements InvoiceRepo {
  private readonly byIdempotency = new Map<string, InvoiceRecord>();
  private readonly byInvoiceNo = new Map<string, InvoiceRecord>();

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}\u0000${idempotencyKey}`;
  }

  private noKey(tenantId: string, invoiceNo: string): string {
    return `${tenantId}\u0000${invoiceNo}`;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<InvoiceRecord | null> {
    return this.byIdempotency.get(this.idemKey(tenantId, idempotencyKey)) ?? null;
  }

  async findByInvoiceNo(tenantId: string, invoiceNo: string): Promise<InvoiceRecord | null> {
    return this.byInvoiceNo.get(this.noKey(tenantId, invoiceNo)) ?? null;
  }

  async insert(record: InvoiceRecord): Promise<void> {
    const idem = this.idemKey(record.tenantId, record.idempotencyKey);
    const no = this.noKey(record.tenantId, record.invoiceNo);
    if (this.byIdempotency.has(idem) || this.byInvoiceNo.has(no)) {
      throw new Error('DUPLICATE_INSERT');
    }
    this.byIdempotency.set(idem, record);
    this.byInvoiceNo.set(no, record);
  }
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateRequest(input: unknown): HandlerResult<RegisterIssuedRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const details: Record<string, unknown> = {};

  if (!isNonEmptyString(raw.tenantId)) details.tenantId = 'must be a non-empty string';
  if (!isNonEmptyString(raw.invoiceNo)) details.invoiceNo = 'must be a non-empty string';
  if (!isNonEmptyString(raw.orderId)) details.orderId = 'must be a non-empty string';
  if (!isNonEmptyString(raw.idempotencyKey)) details.idempotencyKey = 'must be a non-empty string';

  if (typeof raw.amountCents !== 'number' || !Number.isInteger(raw.amountCents) || raw.amountCents <= 0) {
    details.amountCents = 'must be a positive integer';
  }

  if (!isNonEmptyString(raw.currency) || !CURRENCY_RE.test(raw.currency)) {
    details.currency = 'must be a 3-letter uppercase ISO-4217 code';
  }

  if (!isNonEmptyString(raw.issuedAt) || !ISO_DATE_RE.test(raw.issuedAt) || Number.isNaN(Date.parse(raw.issuedAt))) {
    details.issuedAt = 'must be a valid ISO-8601 datetime string';
  }

  if (Object.keys(details).length > 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'invalid request payload', details } };
  }

  return {
    ok: true,
    value: {
      tenantId: (raw.tenantId as string).trim(),
      invoiceNo: (raw.invoiceNo as string).trim(),
      orderId: (raw.orderId as string).trim(),
      amountCents: raw.amountCents as number,
      currency: raw.currency as string,
      issuedAt: raw.issuedAt as string,
      idempotencyKey: (raw.idempotencyKey as string).trim(),
    },
  };
}

function toResponse(record: InvoiceRecord, idempotentReplay: boolean): RegisterIssuedResponse {
  return {
    invoiceId: record.invoiceId,
    tenantId: record.tenantId,
    invoiceNo: record.invoiceNo,
    orderId: record.orderId,
    amountCents: record.amountCents,
    currency: record.currency,
    issuedAt: record.issuedAt,
    status: record.status,
    createdAt: record.createdAt,
    idempotentReplay,
  };
}

function sameBusinessPayload(a: InvoiceRecord, b: RegisterIssuedRequest): boolean {
  return (
    a.invoiceNo === b.invoiceNo &&
    a.orderId === b.orderId &&
    a.amountCents === b.amountCents &&
    a.currency === b.currency &&
    a.issuedAt === b.issuedAt
  );
}

export interface RegisterIssuedDeps {
  repo: InvoiceRepo;
  now?: () => Date;
  newId?: () => string;
}

export class InvoiceRegisterIssuedHandler {
  private readonly repo: InvoiceRepo;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(deps: RegisterIssuedDeps) {
    this.repo = deps.repo;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async handle(input: unknown): Promise<HandlerResult<RegisterIssuedResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) return validated;
    const req = validated.value;

    try {
      const existing = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
      if (existing) {
        if (!sameBusinessPayload(existing, req)) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotency key reused with different payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, value: toResponse(existing, true) };
      }

      const sameNo = await this.repo.findByInvoiceNo(req.tenantId, req.invoiceNo);
      if (sameNo) {
        return {
          ok: false,
          error: {
            code: 'INVOICE_NO_CONFLICT',
            message: 'invoiceNo already registered for tenant',
            details: { invoiceNo: req.invoiceNo },
          },
        };
      }

      const record: InvoiceRecord = {
        invoiceId: this.newId(),
        tenantId: req.tenantId,
        invoiceNo: req.invoiceNo,
        orderId: req.orderId,
        amountCents: req.amountCents,
        currency: req.currency,
        issuedAt: req.issuedAt,
        status: 'ISSUED',
        createdAt: this.now().toISOString(),
        idempotencyKey: req.idempotencyKey,
      };

      try {
        await this.repo.insert(record);
      } catch (err) {
        if (err instanceof Error && err.message === 'DUPLICATE_INSERT') {
          const raced = await this.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
          if (raced && sameBusinessPayload(raced, req)) {
            return { ok: true, value: toResponse(raced, true) };
          }
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'concurrent duplicate registration detected',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        throw err;
      }

      return { ok: true, value: toResponse(record, false) };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unexpected error',
        },
      };
    }
  }
}

export function createInvoiceRegisterIssuedHandler(deps: RegisterIssuedDeps): InvoiceRegisterIssuedHandler {
  return new InvoiceRegisterIssuedHandler(deps);
}
