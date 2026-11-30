import { randomUUID } from 'node:crypto';

export type QuoteStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';

export interface QuoteRecord {
  quoteId: string;
  tenantId: string;
  status: QuoteStatus;
  version: number;
  publishedAt: string | null;
  updatedAt: string;
}

export interface PublishQuoteRequest {
  quoteId: string;
  tenantId: string;
  /** Client supplied idempotency key; identical replays return the same result. */
  idempotencyKey: string;
  /** Optional optimistic-concurrency guard. */
  expectedVersion?: number;
  /** Optional operator id for the audit trail. */
  actorId?: string;
}

export interface PublishQuoteResponse {
  quoteId: string;
  tenantId: string;
  status: QuoteStatus;
  version: number;
  publishedAt: string;
  idempotentReplay: boolean;
}

export type QuotePublishErrorCode =
  | 'INVALID_REQUEST'
  | 'QUOTE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATE_TRANSITION'
  | 'INTERNAL_ERROR';

export class QuotePublishError extends Error {
  readonly code: QuotePublishErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: QuotePublishErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'QuotePublishError';
    this.code = code;
    this.details = details;
  }
}

export type QuotePublishResult =
  | { ok: true; data: PublishQuoteResponse }
  | { ok: false; error: { code: QuotePublishErrorCode; message: string; details?: Record<string, unknown> } };

export interface QuoteRepo {
  findById(tenantId: string, quoteId: string): Promise<QuoteRecord | null>;
  save(record: QuoteRecord): Promise<void>;
  findIdempotency(tenantId: string, idempotencyKey: string): Promise<PublishQuoteResponse | null>;
  saveIdempotency(tenantId: string, idempotencyKey: string, response: PublishQuoteResponse): Promise<void>;
}

export class InMemoryQuoteRepo implements QuoteRepo {
  private readonly quotes = new Map<string, QuoteRecord>();
  private readonly idempotency = new Map<string, PublishQuoteResponse>();

  private quoteKey(tenantId: string, quoteId: string): string {
    return `${tenantId}::${quoteId}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  async findById(tenantId: string, quoteId: string): Promise<QuoteRecord | null> {
    const found = this.quotes.get(this.quoteKey(tenantId, quoteId));
    return found ? { ...found } : null;
  }

  async save(record: QuoteRecord): Promise<void> {
    this.quotes.set(this.quoteKey(record.tenantId, record.quoteId), { ...record });
  }

  async findIdempotency(tenantId: string, idempotencyKey: string): Promise<PublishQuoteResponse | null> {
    const found = this.idempotency.get(this.idemKey(tenantId, idempotencyKey));
    return found ? { ...found } : null;
  }

  async saveIdempotency(
    tenantId: string,
    idempotencyKey: string,
    response: PublishQuoteResponse,
  ): Promise<void> {
    this.idempotency.set(this.idemKey(tenantId, idempotencyKey), { ...response });
  }
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class QuotePublishService {
  private readonly repo: QuoteRepo;
  private readonly clock: Clock;

  constructor(repo: QuoteRepo, clock: Clock = systemClock) {
    this.repo = repo;
    this.clock = clock;
  }

  async publish(request: PublishQuoteRequest): Promise<PublishQuoteResponse> {
    const replay = await this.repo.findIdempotency(request.tenantId, request.idempotencyKey);
    if (replay) {
      return { ...replay, idempotentReplay: true };
    }

    const record = await this.repo.findById(request.tenantId, request.quoteId);
    if (!record) {
      throw new QuotePublishError('QUOTE_NOT_FOUND', `quote ${request.quoteId} not found`, {
        quoteId: request.quoteId,
        tenantId: request.tenantId,
      });
    }

    if (request.expectedVersion !== undefined && record.version !== request.expectedVersion) {
      throw new QuotePublishError(
        'VERSION_CONFLICT',
        `expected version ${request.expectedVersion} but found ${record.version}`,
        { expectedVersion: request.expectedVersion, actualVersion: record.version },
      );
    }

    if (record.status === 'ARCHIVED') {
      throw new QuotePublishError('INVALID_STATE_TRANSITION', 'archived quote cannot be published', {
        status: record.status,
      });
    }

    const nowIso = this.clock.now().toISOString();
    const nextVersion = record.version + 1;
    const updated: QuoteRecord = {
      ...record,
      status: 'PUBLISHED',
      version: nextVersion,
      publishedAt: nowIso,
      updatedAt: nowIso,
    };
    await this.repo.save(updated);

    const response: PublishQuoteResponse = {
      quoteId: updated.quoteId,
      tenantId: updated.tenantId,
      status: updated.status,
      version: updated.version,
      publishedAt: nowIso,
      idempotentReplay: false,
    };
    await this.repo.saveIdempotency(request.tenantId, request.idempotencyKey, response);
    return response;
  }
}

export interface QuotePublishHandlerDeps {
  service: QuotePublishService;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(input: unknown): PublishQuoteRequest | QuotePublishResult {
  if (input === null || typeof input !== 'object') {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;
  const quoteId = raw['quoteId'];
  const tenantId = raw['tenantId'];
  const idempotencyKey = raw['idempotencyKey'];
  const expectedVersion = raw['expectedVersion'];
  const actorId = raw['actorId'];

  if (!isNonEmptyString(quoteId)) {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'quoteId must be a non-empty string' },
    };
  }
  if (!isNonEmptyString(tenantId)) {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'tenantId must be a non-empty string' },
    };
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'idempotencyKey must be a non-empty string' },
    };
  }
  if (expectedVersion !== undefined) {
    if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return {
        ok: false,
        error: { code: 'INVALID_REQUEST', message: 'expectedVersion must be a non-negative integer' },
      };
    }
  }
  if (actorId !== undefined && !isNonEmptyString(actorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'actorId must be a non-empty string when provided' },
    };
  }

  const validated: PublishQuoteRequest = {
    quoteId,
    tenantId,
    idempotencyKey,
  };
  if (expectedVersion !== undefined) {
    validated.expectedVersion = expectedVersion;
  }
  if (actorId !== undefined) {
    validated.actorId = actorId;
  }
  return validated;
}

function isQuotePublishResult(value: PublishQuoteRequest | QuotePublishResult): value is QuotePublishResult {
  return (value as { ok?: unknown }).ok === false;
}

export function createQuotePublishHandler(deps: QuotePublishHandlerDeps) {
  return async function quotePublishHandler(input: unknown): Promise<QuotePublishResult> {
    const validated = validateRequest(input);
    if (isQuotePublishResult(validated)) {
      return validated;
    }
    try {
      const data = await deps.service.publish(validated);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof QuotePublishError) {
        return {
          ok: false,
          error: { code: err.code, message: err.message, details: err.details },
        };
      }
      const message = err instanceof Error ? err.message : 'unexpected error';
      return { ok: false, error: { code: 'INTERNAL_ERROR', message } };
    }
  };
}

export function createDefaultQuotePublishHandler(clock: Clock = systemClock) {
  const repo = new InMemoryQuoteRepo();
  const service = new QuotePublishService(repo, clock);
  return createQuotePublishHandler({ service });
}

export const QUOTE_PUBLISH_API_ID = 'quote.publish' as const;

export function newQuoteId(): string {
  return randomUUID();
}
