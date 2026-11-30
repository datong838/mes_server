import { randomUUID } from 'node:crypto';

export type ResultKind = 'retired' | 'already_retired';

export interface RetireRequest {
  contentId: string;
  reason?: string;
  idempotencyKey: string;
  operatorId: string;
}

export interface RetireResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  contentId: string;
  retiredAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CONTENT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface ErrorResponse {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface SuccessResponse {
  ok: true;
  data: RetireResponse;
}

export type RetireHandlerResponse = SuccessResponse | ErrorResponse;

export interface ContentRecord {
  contentId: string;
  status: 'draft' | 'published' | 'retired';
  retiredAt?: string;
}

export interface RetireRepo {
  findById(contentId: string): Promise<ContentRecord | null>;
  markRetired(contentId: string, retiredAt: string, reason: string | undefined): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<RetireResponse | null>;
  put(key: string, value: RetireResponse): Promise<void>;
}

export interface RetireDeps {
  repo: RetireRepo;
  idempotency: IdempotencyStore;
  now: () => Date;
  newId: () => string;
}

export class InMemoryRetireRepo implements RetireRepo {
  private readonly records = new Map<string, ContentRecord>();

  constructor(seed: ContentRecord[] = []) {
    for (const record of seed) {
      this.records.set(record.contentId, { ...record });
    }
  }

  async findById(contentId: string): Promise<ContentRecord | null> {
    const record = this.records.get(contentId);
    return record ? { ...record } : null;
  }

  async markRetired(contentId: string, retiredAt: string, _reason: string | undefined): Promise<void> {
    const record = this.records.get(contentId);
    if (!record) {
      throw new Error(`content not found: ${contentId}`);
    }
    record.status = 'retired';
    record.retiredAt = retiredAt;
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, RetireResponse>();

  async get(key: string): Promise<RetireResponse | null> {
    const entry = this.entries.get(key);
    return entry ? { ...entry } : null;
  }

  async put(key: string, value: RetireResponse): Promise<void> {
    this.entries.set(key, { ...value });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string): ErrorResponse {
  return { ok: false, code, message };
}

function validate(req: unknown): { ok: true; value: RetireRequest } | { ok: false; error: ErrorResponse } {
  if (typeof req !== 'object' || req === null) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'request must be an object') };
  }
  const raw = req as Record<string, unknown>;
  if (!isNonEmptyString(raw['contentId'])) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'contentId is required') };
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'idempotencyKey is required') };
  }
  if (!isNonEmptyString(raw['operatorId'])) {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'operatorId is required') };
  }
  if (raw['reason'] !== undefined && typeof raw['reason'] !== 'string') {
    return { ok: false, error: fail('INVALID_ARGUMENT', 'reason must be a string when provided') };
  }
  const value: RetireRequest = {
    contentId: raw['contentId'].trim(),
    idempotencyKey: raw['idempotencyKey'].trim(),
    operatorId: raw['operatorId'].trim(),
  };
  if (typeof raw['reason'] === 'string') {
    value.reason = raw['reason'];
  }
  return { ok: true, value };
}

export function createRetireHandler(deps: RetireDeps) {
  return async function handler(req: unknown): Promise<RetireHandlerResponse> {
    const validated = validate(req);
    if (!validated.ok) {
      return validated.error;
    }
    const input = validated.value;

    try {
      const cached = await deps.idempotency.get(input.idempotencyKey);
      if (cached) {
        if (cached.contentId !== input.contentId) {
          return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for another contentId');
        }
        return { ok: true, data: cached };
      }

      const record = await deps.repo.findById(input.contentId);
      if (!record) {
        return fail('CONTENT_NOT_FOUND', `content not found: ${input.contentId}`);
      }

      if (record.status === 'retired') {
        const response: RetireResponse = {
          receiptId: deps.newId(),
          idempotencyKey: input.idempotencyKey,
          resultKind: 'already_retired',
          contentId: record.contentId,
          retiredAt: record.retiredAt ?? deps.now().toISOString(),
        };
        await deps.idempotency.put(input.idempotencyKey, response);
        return { ok: true, data: response };
      }

      const retiredAt = deps.now().toISOString();
      await deps.repo.markRetired(input.contentId, retiredAt, input.reason);

      const response: RetireResponse = {
        receiptId: deps.newId(),
        idempotencyKey: input.idempotencyKey,
        resultKind: 'retired',
        contentId: input.contentId,
        retiredAt,
      };
      await deps.idempotency.put(input.idempotencyKey, response);
      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createDefaultRetireHandler(seed: ContentRecord[] = []): (req: unknown) => Promise<RetireHandlerResponse> {
  return createRetireHandler({
    repo: new InMemoryRetireRepo(seed),
    idempotency: new InMemoryIdempotencyStore(),
    now: () => new Date(),
    newId: () => randomUUID(),
  });
}

export const handler = createDefaultRetireHandler();
