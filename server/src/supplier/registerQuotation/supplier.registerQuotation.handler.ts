import { randomUUID } from 'node:crypto';

export type QuotationStatus = 'draft' | 'submitted';

export interface RegisterQuotationRequest {
  supplierId: string;
  rfqId: string;
  currency: string;
  unitPrice: number;
  quantity: number;
  validUntil: string;
  remark?: string;
  idempotencyKey: string;
}

export interface RegisterQuotationResponse {
  quotationId: string;
  supplierId: string;
  rfqId: string;
  currency: string;
  unitPrice: number;
  quantity: number;
  totalAmount: number;
  validUntil: string;
  status: QuotationStatus;
  createdAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_NUMBER'
  | 'INVALID_DATE'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface QuotationRecord extends RegisterQuotationResponse {
  idempotencyKey: string;
  remark?: string;
}

export interface QuotationRepo {
  findByIdempotencyKey(key: string): Promise<QuotationRecord | undefined>;
  insert(record: QuotationRecord): Promise<void>;
}

export class InMemoryQuotationRepo implements QuotationRepo {
  private readonly byKey = new Map<string, QuotationRecord>();

  async findByIdempotencyKey(key: string): Promise<QuotationRecord | undefined> {
    return this.byKey.get(key);
  }

  async insert(record: QuotationRecord): Promise<void> {
    this.byKey.set(record.idempotencyKey, record);
  }
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z)?$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function validateRegisterQuotationRequest(
  input: unknown,
): HandlerResult<RegisterQuotationRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  const requiredStrings: Array<keyof RegisterQuotationRequest> = [
    'supplierId',
    'rfqId',
    'currency',
    'validUntil',
    'idempotencyKey',
  ];
  for (const field of requiredStrings) {
    if (!isNonEmptyString(raw[field])) {
      return {
        ok: false,
        error: {
          code: 'MISSING_FIELD',
          message: `field '${field}' is required and must be a non-empty string`,
          details: { field },
        },
      };
    }
  }

  const currency = (raw['currency'] as string).trim();
  if (!CURRENCY_RE.test(currency)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: "field 'currency' must be a 3-letter uppercase ISO code",
        details: { field: 'currency', value: currency },
      },
    };
  }

  const unitPrice = raw['unitPrice'];
  if (!isFiniteNumber(unitPrice) || unitPrice <= 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_NUMBER',
        message: "field 'unitPrice' must be a positive finite number",
        details: { field: 'unitPrice' },
      },
    };
  }

  const quantity = raw['quantity'];
  if (!isFiniteNumber(quantity) || quantity <= 0 || !Number.isInteger(quantity)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_NUMBER',
        message: "field 'quantity' must be a positive integer",
        details: { field: 'quantity' },
      },
    };
  }

  const validUntil = (raw['validUntil'] as string).trim();
  if (!ISO_DATE_RE.test(validUntil) || Number.isNaN(Date.parse(validUntil))) {
    return {
      ok: false,
      error: {
        code: 'INVALID_DATE',
        message: "field 'validUntil' must be an ISO-8601 date or datetime string",
        details: { field: 'validUntil', value: validUntil },
      },
    };
  }

  const remarkRaw = raw['remark'];
  if (remarkRaw !== undefined && typeof remarkRaw !== 'string') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: "field 'remark' must be a string when provided",
        details: { field: 'remark' },
      },
    };
  }

  const req: RegisterQuotationRequest = {
    supplierId: (raw['supplierId'] as string).trim(),
    rfqId: (raw['rfqId'] as string).trim(),
    currency,
    unitPrice,
    quantity,
    validUntil,
    idempotencyKey: (raw['idempotencyKey'] as string).trim(),
  };
  if (typeof remarkRaw === 'string') {
    req.remark = remarkRaw;
  }
  return { ok: true, data: req };
}

export class RegisterQuotationService {
  constructor(
    private readonly repo: QuotationRepo,
    private readonly now: () => Date = () => new Date(),
    private readonly idFactory: () => string = () => randomUUID(),
  ) {}

  async register(req: RegisterQuotationRequest): Promise<HandlerResult<RegisterQuotationResponse>> {
    const existing = await this.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      if (
        existing.supplierId !== req.supplierId ||
        existing.rfqId !== req.rfqId ||
        existing.currency !== req.currency ||
        existing.unitPrice !== req.unitPrice ||
        existing.quantity !== req.quantity
      ) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used with different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: toResponse(existing) };
    }

    const createdAt = this.now().toISOString();
    const totalAmount = round2(req.unitPrice * req.quantity);
    const record: QuotationRecord = {
      quotationId: this.idFactory(),
      supplierId: req.supplierId,
      rfqId: req.rfqId,
      currency: req.currency,
      unitPrice: req.unitPrice,
      quantity: req.quantity,
      totalAmount,
      validUntil: req.validUntil,
      status: 'submitted',
      createdAt,
      idempotencyKey: req.idempotencyKey,
    };
    if (req.remark !== undefined) {
      record.remark = req.remark;
    }
    await this.repo.insert(record);
    return { ok: true, data: toResponse(record) };
  }
}

function toResponse(record: QuotationRecord): RegisterQuotationResponse {
  return {
    quotationId: record.quotationId,
    supplierId: record.supplierId,
    rfqId: record.rfqId,
    currency: record.currency,
    unitPrice: record.unitPrice,
    quantity: record.quantity,
    totalAmount: record.totalAmount,
    validUntil: record.validUntil,
    status: record.status,
    createdAt: record.createdAt,
  };
}

export interface HandlerDeps {
  repo?: QuotationRepo;
  now?: () => Date;
  idFactory?: () => string;
}

export async function registerQuotationHandler(
  input: unknown,
  deps: HandlerDeps = {},
): Promise<HandlerResult<RegisterQuotationResponse>> {
  const validated = validateRegisterQuotationRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const service = new RegisterQuotationService(
    deps.repo ?? new InMemoryQuotationRepo(),
    deps.now,
    deps.idFactory,
  );
  return service.register(validated.data);
}
