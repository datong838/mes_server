import { randomUUID } from 'node:crypto';

export type CommercialTermsStatus = 'draft' | 'published' | 'archived';

export interface PublishCommercialTermsRequest {
  orderId: string;
  termsId: string;
  version: number;
  effectiveAt: string;
  actorId: string;
  idempotencyKey: string;
  note?: string;
}

export interface PublishCommercialTermsResponse {
  orderId: string;
  termsId: string;
  version: number;
  status: CommercialTermsStatus;
  effectiveAt: string;
  publishedAt: string;
  idempotencyKey: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'ORDER_NOT_FOUND'
  | 'TERMS_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface OrderRecord {
  orderId: string;
  tenantId: string;
  status: string;
}

export interface CommercialTermsRecord {
  termsId: string;
  orderId: string;
  version: number;
  status: CommercialTermsStatus;
  effectiveAt: string;
  publishedAt: string | null;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestHash: string;
  response: PublishCommercialTermsResponse;
}

export interface OrderRepo {
  findOrder(orderId: string): Promise<OrderRecord | null>;
}

export interface CommercialTermsRepo {
  findTerms(termsId: string): Promise<CommercialTermsRecord | null>;
  findLatestPublished(orderId: string): Promise<CommercialTermsRecord | null>;
  markPublished(termsId: string, publishedAt: string): Promise<CommercialTermsRecord>;
}

export interface IdempotencyRepo {
  find(key: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  orderRepo: OrderRepo;
  termsRepo: CommercialTermsRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
}

const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && ISO_8601_RE.test(v) && !Number.isNaN(Date.parse(v));
}

function stableHash(input: PublishCommercialTermsRequest): string {
  const canonical = JSON.stringify({
    orderId: input.orderId,
    termsId: input.termsId,
    version: input.version,
    effectiveAt: input.effectiveAt,
    actorId: input.actorId,
    note: input.note ?? null,
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i += 1) {
    const c = canonical.charCodeAt(i);
    h1 = (h1 ^ c) >>> 0;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + c * (i + 1)) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function validate(input: unknown): HandlerResult<PublishCommercialTermsRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const missing: string[] = [];
  if (!isNonEmptyString(raw.orderId)) missing.push('orderId');
  if (!isNonEmptyString(raw.termsId)) missing.push('termsId');
  if (!isPositiveInteger(raw.version)) missing.push('version');
  if (!isIsoDate(raw.effectiveAt)) missing.push('effectiveAt');
  if (!isNonEmptyString(raw.actorId)) missing.push('actorId');
  if (!isNonEmptyString(raw.idempotencyKey)) missing.push('idempotencyKey');
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `invalid or missing fields: ${missing.join(', ')}`,
        details: { fields: missing },
      },
    };
  }
  if (raw.note !== undefined && typeof raw.note !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'note must be a string when provided' } };
  }
  return {
    ok: true,
    data: {
      orderId: raw.orderId as string,
      termsId: raw.termsId as string,
      version: raw.version as number,
      effectiveAt: raw.effectiveAt as string,
      actorId: raw.actorId as string,
      idempotencyKey: raw.idempotencyKey as string,
      ...(raw.note !== undefined ? { note: raw.note as string } : {}),
    },
  };
}

export async function publishCommercialTerms(
  input: unknown,
  deps: HandlerDeps,
): Promise<HandlerResult<PublishCommercialTermsResponse>> {
  const validated = validate(input);
  if (!validated.ok) return validated;
  const req = validated.data;
  const requestHash = stableHash(req);

  try {
    const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotency key reused with different payload',
            details: { idempotencyKey: req.idempotencyKey },
          },
        };
      }
      return { ok: true, data: existing.response };
    }

    const order = await deps.orderRepo.findOrder(req.orderId);
    if (!order) {
      return {
        ok: false,
        error: { code: 'ORDER_NOT_FOUND', message: `order not found: ${req.orderId}`, details: { orderId: req.orderId } },
      };
    }

    const terms = await deps.termsRepo.findTerms(req.termsId);
    if (!terms || terms.orderId !== req.orderId) {
      return {
        ok: false,
        error: {
          code: 'TERMS_NOT_FOUND',
          message: `commercial terms not found for order: ${req.termsId}`,
          details: { termsId: req.termsId, orderId: req.orderId },
        },
      };
    }

    if (terms.version !== req.version) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `version mismatch: expected ${terms.version}, got ${req.version}`,
          details: { expected: terms.version, actual: req.version },
        },
      };
    }

    const latest = await deps.termsRepo.findLatestPublished(req.orderId);
    if (latest && latest.version > terms.version) {
      return {
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `a newer version ${latest.version} is already published`,
          details: { latestVersion: latest.version, requestedVersion: terms.version },
        },
      };
    }

    const publishedAt = deps.clock.now().toISOString();
    const updated = await deps.termsRepo.markPublished(terms.termsId, publishedAt);

    const response: PublishCommercialTermsResponse = {
      orderId: updated.orderId,
      termsId: updated.termsId,
      version: updated.version,
      status: updated.status,
      effectiveAt: updated.effectiveAt,
      publishedAt: updated.publishedAt ?? publishedAt,
      idempotencyKey: req.idempotencyKey,
    };

    await deps.idempotencyRepo.save({ idempotencyKey: req.idempotencyKey, requestHash, response });
    return { ok: true, data: response };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message, details: { traceId: randomUUID() } },
    };
  }
}

export function createInMemoryDeps(seed?: {
  orders?: OrderRecord[];
  terms?: CommercialTermsRecord[];
  now?: Date;
}): HandlerDeps {
  const orders = new Map<string, OrderRecord>();
  for (const o of seed?.orders ?? []) orders.set(o.orderId, { ...o });
  const terms = new Map<string, CommercialTermsRecord>();
  for (const t of seed?.terms ?? []) terms.set(t.termsId, { ...t });
  const idem = new Map<string, IdempotencyRecord>();
  let current = seed?.now ?? new Date('2024-01-01T00:00:00.000Z');

  return {
    orderRepo: {
      async findOrder(orderId: string): Promise<OrderRecord | null> {
        const found = orders.get(orderId);
        return found ? { ...found } : null;
      },
    },
    termsRepo: {
      async findTerms(termsId: string): Promise<CommercialTermsRecord | null> {
        const found = terms.get(termsId);
        return found ? { ...found } : null;
      },
      async findLatestPublished(orderId: string): Promise<CommercialTermsRecord | null> {
        let best: CommercialTermsRecord | null = null;
        for (const t of terms.values()) {
          if (t.orderId === orderId && t.status === 'published') {
            if (!best || t.version > best.version) best = { ...t };
          }
        }
        return best;
      },
      async markPublished(termsId: string, publishedAt: string): Promise<CommercialTermsRecord> {
        const found = terms.get(termsId);
        if (!found) throw new Error(`terms disappeared: ${termsId}`);
        const updated: CommercialTermsRecord = { ...found, status: 'published', publishedAt };
        terms.set(termsId, updated);
        return { ...updated };
      },
    },
    idempotencyRepo: {
      async find(key: string): Promise<IdempotencyRecord | null> {
        const found = idem.get(key);
        return found ? { ...found, response: { ...found.response } } : null;
      },
      async save(record: IdempotencyRecord): Promise<void> {
        idem.set(record.idempotencyKey, { ...record, response: { ...record.response } });
      },
    },
    clock: {
      now(): Date {
        return new Date(current.getTime());
      },
    },
  };
}
