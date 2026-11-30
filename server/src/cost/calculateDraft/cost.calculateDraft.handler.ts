import { createHash } from 'node:crypto';

export interface CalculateDraftLineInput {
  lineId: string;
  skuId: string;
  quantity: number;
  unitPrice: number;
  currency: string;
  taxRate?: number;
}

export interface CalculateDraftRequest {
  tenantId: string;
  draftId: string;
  currency: string;
  lines: CalculateDraftLineInput[];
  idempotencyKey: string;
}

export interface CalculateDraftLineResult {
  lineId: string;
  skuId: string;
  quantity: number;
  unitPrice: number;
  netAmount: number;
  taxAmount: number;
  grossAmount: number;
}

export interface CalculateDraftResponse {
  draftId: string;
  tenantId: string;
  currency: string;
  lines: CalculateDraftLineResult[];
  netTotal: number;
  taxTotal: number;
  grossTotal: number;
  idempotencyKey: string;
  calculatedAt: string;
}

export type CostErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export interface CostError {
  code: CostErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: CostError };

export interface DraftRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CalculateDraftResponse | null>;
  save(
    tenantId: string,
    idempotencyKey: string,
    response: CalculateDraftResponse,
  ): Promise<void>;
}

export class InMemoryDraftRepo implements DraftRepo {
  private readonly store = new Map<string, CalculateDraftResponse>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CalculateDraftResponse | null> {
    return this.store.get(this.key(tenantId, idempotencyKey)) ?? null;
  }

  async save(
    tenantId: string,
    idempotencyKey: string,
    response: CalculateDraftResponse,
  ): Promise<void> {
    this.store.set(this.key(tenantId, idempotencyKey), response);
  }
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const MAX_LINES = 500;
const MAX_QUANTITY = 1_000_000;
const MAX_UNIT_PRICE = 1_000_000_000;

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateRequest(input: unknown): CostError | null {
  if (typeof input !== 'object' || input === null) {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const req = input as Record<string, unknown>;

  if (!isNonEmptyString(req.tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(req.draftId)) {
    return { code: 'INVALID_ARGUMENT', message: 'draftId is required' };
  }
  if (!isNonEmptyString(req.idempotencyKey)) {
    return { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' };
  }
  if (!isNonEmptyString(req.currency) || !CURRENCY_RE.test(req.currency)) {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'currency must be a 3-letter uppercase ISO code',
    };
  }
  if (!Array.isArray(req.lines) || req.lines.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'lines must be a non-empty array' };
  }
  if (req.lines.length > MAX_LINES) {
    return {
      code: 'INVALID_ARGUMENT',
      message: `lines must not exceed ${MAX_LINES} entries`,
    };
  }

  const seen = new Set<string>();
  for (let i = 0; i < req.lines.length; i += 1) {
    const raw = req.lines[i];
    if (typeof raw !== 'object' || raw === null) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}] must be an object`,
      };
    }
    const line = raw as Record<string, unknown>;
    if (!isNonEmptyString(line.lineId)) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}].lineId is required` };
    }
    if (seen.has(line.lineId)) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].lineId duplicated: ${line.lineId}`,
      };
    }
    seen.add(line.lineId);
    if (!isNonEmptyString(line.skuId)) {
      return { code: 'INVALID_ARGUMENT', message: `lines[${i}].skuId is required` };
    }
    if (!isFiniteNumber(line.quantity) || line.quantity <= 0 || line.quantity > MAX_QUANTITY) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].quantity must be in (0, ${MAX_QUANTITY}]`,
      };
    }
    if (!isFiniteNumber(line.unitPrice) || line.unitPrice < 0 || line.unitPrice > MAX_UNIT_PRICE) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].unitPrice must be in [0, ${MAX_UNIT_PRICE}]`,
      };
    }
    if (!isNonEmptyString(line.currency) || !CURRENCY_RE.test(line.currency)) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].currency must be a 3-letter uppercase ISO code`,
      };
    }
    if (line.currency !== req.currency) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `lines[${i}].currency must match request currency`,
      };
    }
    if (line.taxRate !== undefined) {
      if (!isFiniteNumber(line.taxRate) || line.taxRate < 0 || line.taxRate > 1) {
        return {
          code: 'INVALID_ARGUMENT',
          message: `lines[${i}].taxRate must be in [0, 1]`,
        };
      }
    }
  }

  return null;
}

function computeDraft(req: CalculateDraftRequest, now: Date): CalculateDraftResponse {
  const lines: CalculateDraftLineResult[] = req.lines.map((line) => {
    const netAmount = round2(line.quantity * line.unitPrice);
    const taxRate = line.taxRate ?? 0;
    const taxAmount = round2(netAmount * taxRate);
    const grossAmount = round2(netAmount + taxAmount);
    return {
      lineId: line.lineId,
      skuId: line.skuId,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      netAmount,
      taxAmount,
      grossAmount,
    };
  });

  const netTotal = round2(lines.reduce((acc, l) => acc + l.netAmount, 0));
  const taxTotal = round2(lines.reduce((acc, l) => acc + l.taxAmount, 0));
  const grossTotal = round2(lines.reduce((acc, l) => acc + l.grossAmount, 0));

  return {
    draftId: req.draftId,
    tenantId: req.tenantId,
    currency: req.currency,
    lines,
    netTotal,
    taxTotal,
    grossTotal,
    idempotencyKey: req.idempotencyKey,
    calculatedAt: now.toISOString(),
  };
}

export function fingerprintRequest(req: CalculateDraftRequest): string {
  const canonical = JSON.stringify({
    tenantId: req.tenantId,
    draftId: req.draftId,
    currency: req.currency,
    lines: req.lines.map((l) => ({
      lineId: l.lineId,
      skuId: l.skuId,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      currency: l.currency,
      taxRate: l.taxRate ?? 0,
    })),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export class CalculateDraftHandler {
  constructor(
    private readonly repo: DraftRepo,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async handle(input: unknown): Promise<HandlerResult<CalculateDraftResponse>> {
    const validationError = validateRequest(input);
    if (validationError) {
      return { ok: false, error: validationError };
    }
    const req = input as CalculateDraftRequest;

    try {
      const existing = await this.repo.findByIdempotencyKey(
        req.tenantId,
        req.idempotencyKey,
      );
      if (existing) {
        const sameFingerprint =
          existing.draftId === req.draftId &&
          existing.currency === req.currency &&
          existing.lines.length === req.lines.length;
        if (!sameFingerprint) {
          return {
            ok: false,
            error: {
              code: 'DUPLICATE_REQUEST',
              message: 'idempotencyKey already used with a different payload',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return { ok: true, value: existing };
      }

      const response = computeDraft(req, this.clock());
      await this.repo.save(req.tenantId, req.idempotencyKey, response);
      return { ok: true, value: response };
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

export function createCalculateDraftHandler(
  repo: DraftRepo = new InMemoryDraftRepo(),
  clock?: () => Date,
): CalculateDraftHandler {
  return new CalculateDraftHandler(repo, clock);
}
