import { randomUUID } from 'node:crypto';

export type RepriceStrategy = 'cost_plus' | 'market' | 'manual';

export interface RepriceBatchItem {
  quoteId: string;
  strategy: RepriceStrategy;
  adjustmentPct?: number;
  fixedPrice?: number;
}

export interface RepriceBatchRequest {
  tenantId: string;
  batchId?: string;
  items: RepriceBatchItem[];
  dryRun?: boolean;
}

export interface RepriceBatchItemResult {
  quoteId: string;
  status: 'repriced' | 'skipped' | 'failed';
  oldPrice?: number;
  newPrice?: number;
  reason?: string;
}

export interface RepriceBatchResponse {
  batchId: string;
  tenantId: string;
  dryRun: boolean;
  total: number;
  repriced: number;
  skipped: number;
  failed: number;
  results: RepriceBatchItemResult[];
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface QuoteRecord {
  quoteId: string;
  tenantId: string;
  basePrice: number;
  currency: string;
  version: number;
}

export interface RepriceRepo {
  getQuotes(tenantId: string, quoteIds: string[]): Promise<QuoteRecord[]>;
  saveRepriced(
    tenantId: string,
    updates: Array<{ quoteId: string; newPrice: number; expectedVersion: number }>,
  ): Promise<void>;
  findBatch(tenantId: string, batchId: string): Promise<RepriceBatchResponse | null>;
  saveBatch(tenantId: string, batchId: string, response: RepriceBatchResponse): Promise<void>;
}

export interface HandlerDeps {
  repo: RepriceRepo;
  newId?: () => string;
  now?: () => number;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    'code' in v &&
    'message' in v &&
    typeof (v as { code: unknown }).code === 'string' &&
    typeof (v as { message: unknown }).message === 'string'
  );
}

const STRATEGIES: readonly RepriceStrategy[] = ['cost_plus', 'market', 'manual'];

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isStrategy(v: unknown): v is RepriceStrategy {
  return typeof v === 'string' && (STRATEGIES as readonly string[]).includes(v);
}

function validateItem(raw: unknown, index: number): HandlerError | RepriceBatchItem {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}] must be an object` };
  }
  const item = raw as Record<string, unknown>;
  if (!isNonEmptyString(item.quoteId)) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].quoteId is required` };
  }
  if (!isStrategy(item.strategy)) {
    return {
      code: 'INVALID_ARGUMENT',
      message: `items[${index}].strategy must be one of ${STRATEGIES.join(', ')}`,
    };
  }
  const out: RepriceBatchItem = { quoteId: item.quoteId, strategy: item.strategy };
  if (item.adjustmentPct !== undefined) {
    if (!isFiniteNumber(item.adjustmentPct)) {
      return { code: 'INVALID_ARGUMENT', message: `items[${index}].adjustmentPct must be a finite number` };
    }
    out.adjustmentPct = item.adjustmentPct;
  }
  if (item.fixedPrice !== undefined) {
    if (!isFiniteNumber(item.fixedPrice) || item.fixedPrice < 0) {
      return { code: 'INVALID_ARGUMENT', message: `items[${index}].fixedPrice must be a non-negative number` };
    }
    out.fixedPrice = item.fixedPrice;
  }
  if (out.strategy === 'manual' && out.fixedPrice === undefined) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].fixedPrice is required for manual strategy` };
  }
  if (out.strategy !== 'manual' && out.adjustmentPct === undefined) {
    return { code: 'INVALID_ARGUMENT', message: `items[${index}].adjustmentPct is required for ${out.strategy} strategy` };
  }
  return out;
}

function validateRequest(raw: unknown): HandlerError | RepriceBatchRequest {
  if (raw == null || typeof raw !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const body = raw as Record<string, unknown>;
  if (!isNonEmptyString(body.tenantId)) {
    return { code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (body.batchId !== undefined && !isNonEmptyString(body.batchId)) {
    return { code: 'INVALID_ARGUMENT', message: 'batchId must be a non-empty string when provided' };
  }
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
    return { code: 'INVALID_ARGUMENT', message: 'dryRun must be a boolean when provided' };
  }
  if (!Array.isArray(body.items) || body.items.length === 0) {
    return { code: 'INVALID_ARGUMENT', message: 'items must be a non-empty array' };
  }
  const items: RepriceBatchItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < body.items.length; i += 1) {
    const parsed = validateItem(body.items[i], i);
    if (isHandlerError(parsed)) {
      return parsed;
    }
    if (seen.has(parsed.quoteId)) {
      return { code: 'INVALID_ARGUMENT', message: `duplicate quoteId in items: ${parsed.quoteId}` };
    }
    seen.add(parsed.quoteId);
    items.push(parsed);
  }
  const req: RepriceBatchRequest = { tenantId: body.tenantId, items };
  if (body.batchId !== undefined) {
    req.batchId = body.batchId;
  }
  if (body.dryRun !== undefined) {
    req.dryRun = body.dryRun;
  }
  return req;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function computeNewPrice(quote: QuoteRecord, item: RepriceBatchItem): number {
  if (item.strategy === 'manual') {
    return round2(item.fixedPrice ?? quote.basePrice);
  }
  const pct = item.adjustmentPct ?? 0;
  return round2(quote.basePrice * (1 + pct / 100));
}

export function createRepriceBatchHandler(deps: HandlerDeps) {
  const newId = deps.newId ?? randomUUID;

  return async function repriceBatch(raw: unknown): Promise<HandlerResult<RepriceBatchResponse>> {
    const parsed = validateRequest(raw);
    if (isHandlerError(parsed)) {
      return { ok: false, error: parsed };
    }
    const req = parsed;
    const batchId = req.batchId ?? newId();
    const dryRun = req.dryRun === true;

    try {
      const existing = await deps.repo.findBatch(req.tenantId, batchId);
      if (existing !== null) {
        return { ok: true, data: existing };
      }

      const quoteIds = req.items.map((i) => i.quoteId);
      const quotes = await deps.repo.getQuotes(req.tenantId, quoteIds);
      const byId = new Map<string, QuoteRecord>();
      for (const q of quotes) {
        if (q.tenantId === req.tenantId) {
          byId.set(q.quoteId, q);
        }
      }

      const results: RepriceBatchItemResult[] = [];
      const updates: Array<{ quoteId: string; newPrice: number; expectedVersion: number }> = [];

      for (const item of req.items) {
        const quote = byId.get(item.quoteId);
        if (quote === undefined) {
          results.push({ quoteId: item.quoteId, status: 'failed', reason: 'QUOTE_NOT_FOUND' });
          continue;
        }
        const newPrice = computeNewPrice(quote, item);
        if (newPrice === quote.basePrice) {
          results.push({
            quoteId: item.quoteId,
            status: 'skipped',
            oldPrice: quote.basePrice,
            newPrice,
            reason: 'PRICE_UNCHANGED',
          });
          continue;
        }
        results.push({
          quoteId: item.quoteId,
          status: 'repriced',
          oldPrice: quote.basePrice,
          newPrice,
        });
        updates.push({ quoteId: item.quoteId, newPrice, expectedVersion: quote.version });
      }

      if (!dryRun && updates.length > 0) {
        await deps.repo.saveRepriced(req.tenantId, updates);
      }

      const repriced = results.filter((r) => r.status === 'repriced').length;
      const skipped = results.filter((r) => r.status === 'skipped').length;
      const failed = results.filter((r) => r.status === 'failed').length;

      const response: RepriceBatchResponse = {
        batchId,
        tenantId: req.tenantId,
        dryRun,
        total: results.length,
        repriced,
        skipped,
        failed,
        results,
      };

      if (!dryRun) {
        await deps.repo.saveBatch(req.tenantId, batchId, response);
      }

      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, error: { code: 'INTERNAL', message } };
    }
  };
}

export type RepriceBatchHandler = ReturnType<typeof createRepriceBatchHandler>;
