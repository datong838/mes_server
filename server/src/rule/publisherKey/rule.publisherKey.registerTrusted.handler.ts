import { randomUUID } from 'node:crypto';

export type RegisterTrustedInput = {
  publisherKey: string;
  trusted: boolean;
  reason?: string;
  operatorId: string;
  requestId?: string;
};

export type RegisterTrustedRecord = {
  id: string;
  publisherKey: string;
  trusted: boolean;
  reason: string | null;
  operatorId: string;
  requestId: string;
  createdAt: string;
};

export type RegisterTrustedResult = {
  record: RegisterTrustedRecord;
  idempotent: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'PUBLISHER_KEY_NOT_FOUND'
  | 'CONFLICT';

export class RuleError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RuleError';
    this.code = code;
    this.details = details;
  }
}

export interface PublisherKeyRepo {
  exists(publisherKey: string): Promise<boolean>;
  findByIdempotencyKey(idempotencyKey: string): Promise<RegisterTrustedRecord | null>;
  insert(record: RegisterTrustedRecord, idempotencyKey: string): Promise<void>;
}

export class InMemoryPublisherKeyRepo implements PublisherKeyRepo {
  private readonly knownKeys: Set<string>;
  private readonly byIdempotencyKey = new Map<string, RegisterTrustedRecord>();

  constructor(knownKeys: string[] = []) {
    this.knownKeys = new Set(knownKeys);
  }

  async exists(publisherKey: string): Promise<boolean> {
    return this.knownKeys.has(publisherKey);
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<RegisterTrustedRecord | null> {
    return this.byIdempotencyKey.get(idempotencyKey) ?? null;
  }

  async insert(record: RegisterTrustedRecord, idempotencyKey: string): Promise<void> {
    if (this.byIdempotencyKey.has(idempotencyKey)) {
      throw new RuleError('CONFLICT', 'duplicate idempotency key', { idempotencyKey });
    }
    this.byIdempotencyKey.set(idempotencyKey, record);
  }
}

const PUBLISHER_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RuleError('INVALID_ARGUMENT', `${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

export function validateInput(raw: unknown): RegisterTrustedInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new RuleError('INVALID_ARGUMENT', 'payload must be an object');
  }
  const obj = raw as Record<string, unknown>;

  const publisherKey = assertNonEmptyString(obj.publisherKey, 'publisherKey');
  if (!PUBLISHER_KEY_PATTERN.test(publisherKey)) {
    throw new RuleError('INVALID_ARGUMENT', 'publisherKey format invalid', { field: 'publisherKey' });
  }

  if (typeof obj.trusted !== 'boolean') {
    throw new RuleError('INVALID_ARGUMENT', 'trusted must be a boolean', { field: 'trusted' });
  }

  const operatorId = assertNonEmptyString(obj.operatorId, 'operatorId');

  let reason: string | undefined;
  if (obj.reason !== undefined && obj.reason !== null) {
    if (typeof obj.reason !== 'string') {
      throw new RuleError('INVALID_ARGUMENT', 'reason must be a string', { field: 'reason' });
    }
    const trimmed = obj.reason.trim();
    if (trimmed.length > 512) {
      throw new RuleError('INVALID_ARGUMENT', 'reason too long', { field: 'reason' });
    }
    reason = trimmed.length > 0 ? trimmed : undefined;
  }

  let requestId: string | undefined;
  if (obj.requestId !== undefined && obj.requestId !== null) {
    requestId = assertNonEmptyString(obj.requestId, 'requestId');
  }

  return { publisherKey, trusted: obj.trusted, reason, operatorId, requestId };
}

export function buildIdempotencyKey(input: RegisterTrustedInput): string {
  return [input.publisherKey, String(input.trusted), input.operatorId, input.requestId ?? ''].join('|');
}

export class RegisterTrustedService {
  constructor(private readonly repo: PublisherKeyRepo) {}

  async execute(raw: unknown): Promise<RegisterTrustedResult> {
    const input = validateInput(raw);
    const idempotencyKey = buildIdempotencyKey(input);

    const existing = await this.repo.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      return { record: existing, idempotent: true };
    }

    const known = await this.repo.exists(input.publisherKey);
    if (!known) {
      throw new RuleError('PUBLISHER_KEY_NOT_FOUND', 'publisherKey not found', {
        publisherKey: input.publisherKey,
      });
    }

    const record: RegisterTrustedRecord = {
      id: randomUUID(),
      publisherKey: input.publisherKey,
      trusted: input.trusted,
      reason: input.reason ?? null,
      operatorId: input.operatorId,
      requestId: input.requestId ?? randomUUID(),
      createdAt: new Date().toISOString(),
    };

    await this.repo.insert(record, idempotencyKey);
    return { record, idempotent: false };
  }
}

export type HandlerResponse =
  | { ok: true; data: RegisterTrustedResult }
  | { ok: false; code: ErrorCode; message: string; details?: Record<string, unknown> };

export function createRegisterTrustedHandler(repo: PublisherKeyRepo) {
  const service = new RegisterTrustedService(repo);
  return async function handler(raw: unknown): Promise<HandlerResponse> {
    try {
      const data = await service.execute(raw);
      return { ok: true, data };
    } catch (err) {
      if (err instanceof RuleError) {
        return { ok: false, code: err.code, message: err.message, details: err.details };
      }
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: err instanceof Error ? err.message : 'unknown error',
      };
    }
  };
}
