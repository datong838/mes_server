import { randomUUID } from 'node:crypto';

export type PublishEquivalenceStatus = 'draft' | 'published' | 'archived';

export interface PublishEquivalenceItem {
  itemId: string;
  sourceRevision: string;
  targetRevision: string;
  equivalent: boolean;
  notes?: string;
}

export interface PublishEquivalenceRequest {
  projectId: string;
  baselineId: string;
  items: PublishEquivalenceItem[];
  status?: PublishEquivalenceStatus;
  idempotencyKey?: string;
}

export interface PublishEquivalenceResult {
  publicationId: string;
  projectId: string;
  baselineId: string;
  status: PublishEquivalenceStatus;
  itemCount: number;
  equivalentCount: number;
  nonEquivalentCount: number;
  publishedAt: string;
  idempotentReplay: boolean;
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'DUPLICATE_SUBMISSION'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface PublishEquivalenceRepo {
  findByIdempotencyKey(key: string): Promise<PublishEquivalenceResult | null>;
  save(key: string, result: PublishEquivalenceResult): Promise<void>;
}

export interface PublishEquivalenceDeps {
  repo: PublishEquivalenceRepo;
  newId?: () => string;
  now?: () => Date;
}

function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPublishEquivalenceItem(v: unknown): v is PublishEquivalenceItem {
  if (typeof v !== 'object' || v === null) {
    return false;
  }
  const item = v as Record<string, unknown>;
  return (
    isNonEmptyString(item.itemId) &&
    isNonEmptyString(item.sourceRevision) &&
    isNonEmptyString(item.targetRevision) &&
    typeof item.equivalent === 'boolean' &&
    (item.notes === undefined || typeof item.notes === 'string')
  );
}

const VALID_STATUSES: readonly PublishEquivalenceStatus[] = ['draft', 'published', 'archived'];

function isStatus(v: unknown): v is PublishEquivalenceStatus {
  return typeof v === 'string' && (VALID_STATUSES as readonly string[]).includes(v);
}

function validateRequest(
  input: unknown,
): PublishEquivalenceRequest | HandlerError {
  if (typeof input !== 'object' || input === null) {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.projectId)) {
    return { code: 'MISSING_FIELD', message: 'projectId is required', details: { field: 'projectId' } };
  }
  if (!isNonEmptyString(raw.baselineId)) {
    return { code: 'MISSING_FIELD', message: 'baselineId is required', details: { field: 'baselineId' } };
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) {
    return { code: 'MISSING_FIELD', message: 'items must be a non-empty array', details: { field: 'items' } };
  }

  const items: PublishEquivalenceItem[] = [];
  for (let i = 0; i < raw.items.length; i += 1) {
    const candidate: unknown = raw.items[i];
    if (!isPublishEquivalenceItem(candidate)) {
      return {
        code: 'INVALID_ARGUMENT',
        message: `items[${i}] is invalid`,
        details: { index: i },
      };
    }
    items.push(candidate);
  }

  let status: PublishEquivalenceStatus = 'published';
  if (raw.status !== undefined) {
    if (!isStatus(raw.status)) {
      return {
        code: 'INVALID_ARGUMENT',
        message: 'status must be one of draft|published|archived',
        details: { field: 'status' },
      };
    }
    status = raw.status;
  }

  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return {
      code: 'INVALID_ARGUMENT',
      message: 'idempotencyKey must be a non-empty string when provided',
      details: { field: 'idempotencyKey' },
    };
  }

  const request: PublishEquivalenceRequest = {
    projectId: raw.projectId,
    baselineId: raw.baselineId,
    items,
    status,
  };
  if (isNonEmptyString(raw.idempotencyKey)) {
    request.idempotencyKey = raw.idempotencyKey;
  }
  return request;
}

function buildResult(
  request: PublishEquivalenceRequest,
  publicationId: string,
  publishedAt: string,
  idempotentReplay: boolean,
): PublishEquivalenceResult {
  const equivalentCount = request.items.filter((item) => item.equivalent).length;
  return {
    publicationId,
    projectId: request.projectId,
    baselineId: request.baselineId,
    status: request.status ?? 'published',
    itemCount: request.items.length,
    equivalentCount,
    nonEquivalentCount: request.items.length - equivalentCount,
    publishedAt,
    idempotentReplay,
  };
}

export function createPublishEquivalenceHandler(deps: PublishEquivalenceDeps) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return async function publishEquivalence(
    input: unknown,
  ): Promise<HandlerResult<PublishEquivalenceResult>> {
    const validated = validateRequest(input);
    if (isHandlerError(validated)) {
      return { ok: false, error: validated };
    }
    const request = validated;

    try {
      if (request.idempotencyKey !== undefined) {
        const existing = await deps.repo.findByIdempotencyKey(request.idempotencyKey);
        if (existing !== null) {
          return {
            ok: true,
            data: { ...existing, idempotentReplay: true },
          };
        }
      }

      const publicationId = newId();
      const publishedAt = now().toISOString();
      const result = buildResult(request, publicationId, publishedAt, false);

      if (request.idempotencyKey !== undefined) {
        await deps.repo.save(request.idempotencyKey, result);
      }

      return { ok: true, data: result };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export function createInMemoryPublishEquivalenceRepo(): PublishEquivalenceRepo {
  const store = new Map<string, PublishEquivalenceResult>();
  return {
    async findByIdempotencyKey(key: string): Promise<PublishEquivalenceResult | null> {
      const found = store.get(key);
      return found === undefined ? null : { ...found };
    },
    async save(key: string, result: PublishEquivalenceResult): Promise<void> {
      store.set(key, { ...result });
    },
  };
}
