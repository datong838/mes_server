import { randomUUID } from 'node:crypto';

export type DecompositionStatus = 'draft' | 'published';

export interface DecompositionItem {
  readonly itemId: string;
  readonly energyType: string;
  readonly amount: number;
  readonly unit: string;
}

export interface PublishDecompositionRequest {
  readonly decompositionId: string;
  readonly tenantId: string;
  readonly period: string;
  readonly items: ReadonlyArray<DecompositionItem>;
  readonly idempotencyKey?: string;
}

export interface PublishDecompositionResponse {
  readonly decompositionId: string;
  readonly tenantId: string;
  readonly period: string;
  readonly status: DecompositionStatus;
  readonly publishedAt: string;
  readonly itemCount: number;
  readonly totalAmount: number;
  readonly idempotentReplay: boolean;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'ALREADY_PUBLISHED'
  | 'CONFLICT';

export interface HandlerError {
  readonly code: HandlerErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, string>>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface DecompositionRecord {
  readonly decompositionId: string;
  readonly tenantId: string;
  readonly period: string;
  readonly status: DecompositionStatus;
  readonly items: ReadonlyArray<DecompositionItem>;
  readonly publishedAt: string | null;
  readonly idempotencyKey: string | null;
}

export interface DecompositionRepo {
  findById(decompositionId: string, tenantId: string): Promise<DecompositionRecord | null>;
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<DecompositionRecord | null>;
  markPublished(
    decompositionId: string,
    tenantId: string,
    publishedAt: string,
    idempotencyKey: string | null,
  ): Promise<DecompositionRecord>;
}

export interface HandlerDeps {
  readonly repo: DecompositionRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function fail(code: HandlerErrorCode, message: string, details?: Record<string, string>): HandlerResult<never> {
  return details === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, details } };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

const PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function validateItem(raw: unknown, index: number): HandlerResult<DecompositionItem> {
  if (raw == null || typeof raw !== 'object') {
    return fail('INVALID_ARGUMENT', `items[${index}] must be an object`);
  }
  const item = raw as Record<string, unknown>;
  if (!isNonEmptyString(item.itemId)) {
    return fail('INVALID_ARGUMENT', `items[${index}].itemId must be a non-empty string`);
  }
  if (!isNonEmptyString(item.energyType)) {
    return fail('INVALID_ARGUMENT', `items[${index}].energyType must be a non-empty string`);
  }
  if (!isFiniteNumber(item.amount) || item.amount < 0) {
    return fail('INVALID_ARGUMENT', `items[${index}].amount must be a non-negative finite number`);
  }
  if (!isNonEmptyString(item.unit)) {
    return fail('INVALID_ARGUMENT', `items[${index}].unit must be a non-empty string`);
  }
  return {
    ok: true,
    value: {
      itemId: item.itemId,
      energyType: item.energyType,
      amount: item.amount,
      unit: item.unit,
    },
  };
}

function validateRequest(raw: unknown): HandlerResult<PublishDecompositionRequest> {
  if (raw == null || typeof raw !== 'object') {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const body = raw as Record<string, unknown>;
  if (!isNonEmptyString(body.decompositionId)) {
    return fail('INVALID_ARGUMENT', 'decompositionId must be a non-empty string');
  }
  if (!isNonEmptyString(body.tenantId)) {
    return fail('INVALID_ARGUMENT', 'tenantId must be a non-empty string');
  }
  if (!isNonEmptyString(body.period) || !PERIOD_PATTERN.test(body.period)) {
    return fail('INVALID_ARGUMENT', 'period must match YYYY-MM');
  }
  if (!Array.isArray(body.items) || body.items.length === 0) {
    return fail('INVALID_ARGUMENT', 'items must be a non-empty array');
  }
  const items: DecompositionItem[] = [];
  for (let i = 0; i < body.items.length; i += 1) {
    const parsed = validateItem(body.items[i], i);
    if (!parsed.ok) {
      return parsed;
    }
    items.push(parsed.value);
  }
  if (body.idempotencyKey !== undefined && !isNonEmptyString(body.idempotencyKey)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey must be a non-empty string when provided');
  }
  const idempotencyKey = body.idempotencyKey === undefined ? undefined : body.idempotencyKey;
  return {
    ok: true,
    value: {
      decompositionId: body.decompositionId,
      tenantId: body.tenantId,
      period: body.period,
      items,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    },
  };
}

function toResponse(record: DecompositionRecord, idempotentReplay: boolean): PublishDecompositionResponse {
  const totalAmount = record.items.reduce((sum, item) => sum + item.amount, 0);
  return {
    decompositionId: record.decompositionId,
    tenantId: record.tenantId,
    period: record.period,
    status: record.status,
    publishedAt: record.publishedAt ?? new Date(0).toISOString(),
    itemCount: record.items.length,
    totalAmount,
    idempotentReplay,
  };
}

export async function publishDecomposition(
  deps: HandlerDeps,
  rawRequest: unknown,
): Promise<HandlerResult<PublishDecompositionResponse>> {
  const validated = validateRequest(rawRequest);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;

  if (req.idempotencyKey !== undefined) {
    const replay = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (replay !== null) {
      if (replay.decompositionId !== req.decompositionId) {
        return fail('CONFLICT', 'idempotencyKey already used for a different decomposition', {
          idempotencyKey: req.idempotencyKey,
          existingDecompositionId: replay.decompositionId,
        });
      }
      return { ok: true, value: toResponse(replay, true) };
    }
  }

  const existing = await deps.repo.findById(req.decompositionId, req.tenantId);
  if (existing === null) {
    return fail('NOT_FOUND', 'decomposition not found', {
      decompositionId: req.decompositionId,
      tenantId: req.tenantId,
    });
  }
  if (existing.status === 'published') {
    if (req.idempotencyKey !== undefined && existing.idempotencyKey === req.idempotencyKey) {
      return { ok: true, value: toResponse(existing, true) };
    }
    return fail('ALREADY_PUBLISHED', 'decomposition already published', {
      decompositionId: req.decompositionId,
    });
  }

  const publishedAt = now().toISOString();
  const idempotencyKey = req.idempotencyKey ?? `pub-${newId()}`;
  const updated = await deps.repo.markPublished(
    req.decompositionId,
    req.tenantId,
    publishedAt,
    idempotencyKey,
  );
  return { ok: true, value: toResponse(updated, false) };
}

export function createInMemoryDecompositionRepo(
  seed: ReadonlyArray<DecompositionRecord> = [],
): DecompositionRepo {
  const store = new Map<string, DecompositionRecord>();
  for (const record of seed) {
    store.set(`${record.tenantId}::${record.decompositionId}`, record);
  }
  return {
    async findById(decompositionId: string, tenantId: string): Promise<DecompositionRecord | null> {
      return store.get(`${tenantId}::${decompositionId}`) ?? null;
    },
    async findByIdempotencyKey(
      tenantId: string,
      idempotencyKey: string,
    ): Promise<DecompositionRecord | null> {
      for (const record of store.values()) {
        if (record.tenantId === tenantId && record.idempotencyKey === idempotencyKey) {
          return record;
        }
      }
      return null;
    },
    async markPublished(
      decompositionId: string,
      tenantId: string,
      publishedAt: string,
      idempotencyKey: string | null,
    ): Promise<DecompositionRecord> {
      const key = `${tenantId}::${decompositionId}`;
      const current = store.get(key);
      if (current === undefined) {
        throw new Error(`decomposition not found: ${decompositionId}`);
      }
      const next: DecompositionRecord = {
        ...current,
        status: 'published',
        publishedAt,
        idempotencyKey,
      };
      store.set(key, next);
      return next;
    },
  };
}
