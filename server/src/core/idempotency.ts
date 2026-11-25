import type { JsonValue } from './validate.js';

export type IdempotencyStatus = 'in_progress' | 'completed' | 'failed';

export interface IdempotencyFailure {
  code: string;
  message: string;
  details?: JsonValue;
}

export interface IdempotencyRecord<TResult = JsonValue> {
  key: string;
  apiId: string;
  requestHash: string;
  status: IdempotencyStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  result?: TResult;
  error?: IdempotencyFailure;
  receiptId?: string;
}

export interface IdempotencyStore<TResult = JsonValue> {
  get(key: string): Promise<IdempotencyRecord<TResult> | undefined>;
  set(record: IdempotencyRecord<TResult>): Promise<void>;
  delete(key: string): Promise<void>;
}

export class InMemoryIdempotencyStore<TResult = JsonValue> implements IdempotencyStore<TResult> {
  private readonly records = new Map<string, IdempotencyRecord<TResult>>();

  async get(key: string): Promise<IdempotencyRecord<TResult> | undefined> {
    const record = this.records.get(key);
    return record === undefined ? undefined : { ...record };
  }

  async set(record: IdempotencyRecord<TResult>): Promise<void> {
    this.records.set(record.key, { ...record });
  }

  async delete(key: string): Promise<void> {
    this.records.delete(key);
  }

  async clear(): Promise<void> {
    this.records.clear();
  }

  async snapshot(): Promise<IdempotencyRecord<TResult>[]> {
    return [...this.records.values()].map((record) => ({ ...record }));
  }
}

export interface IdempotencyServiceOptions<TResult = JsonValue> {
  store?: IdempotencyStore<TResult>;
  ttlMs?: number;
  now?: () => Date;
}

export interface BeginIdempotencyInput {
  apiId: string;
  idempotencyKey: string;
  requestHash: string;
}

export type BeginIdempotencyResult<TResult = JsonValue> =
  | { kind: 'new'; record: IdempotencyRecord<TResult> }
  | { kind: 'replay'; record: IdempotencyRecord<TResult> }
  | { kind: 'in_progress'; record: IdempotencyRecord<TResult> }
  | { kind: 'conflict'; code: 'IDEMPOTENCY_KEY_REUSED'; record: IdempotencyRecord<TResult> };

export class IdempotencyException extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'IdempotencyException';
    this.code = code;
  }
}

function assertNonEmpty(value: string, field: string): void {
  if (value.length === 0) {
    throw new IdempotencyException('IDEMPOTENCY_INVALID_INPUT', `${field} must be non-empty`);
  }
}

export class IdempotencyService<TResult = JsonValue> {
  private readonly store: IdempotencyStore<TResult>;
  private readonly ttlMs: number;
  private readonly clock: () => Date;

  constructor(options: IdempotencyServiceOptions<TResult> = {}) {
    this.store = options.store ?? new InMemoryIdempotencyStore<TResult>();
    this.ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) {
      throw new IdempotencyException('IDEMPOTENCY_INVALID_OPTIONS', 'ttlMs must be a positive number');
    }
    this.clock = options.now ?? (() => new Date());
  }

  async begin(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult<TResult>> {
    assertNonEmpty(input.apiId, 'apiId');
    assertNonEmpty(input.idempotencyKey, 'idempotencyKey');
    if (input.idempotencyKey.length > 128) {
      throw new IdempotencyException('IDEMPOTENCY_INVALID_INPUT', 'idempotencyKey must be at most 128 characters');
    }
    assertNonEmpty(input.requestHash, 'requestHash');
    const now = this.clock();
    if (Number.isNaN(now.getTime())) {
      throw new IdempotencyException('IDEMPOTENCY_INVALID_TIME', 'clock returned an invalid date');
    }
    const nowIso = now.toISOString();
    const existing = await this.store.get(input.idempotencyKey);
    if (existing !== undefined && !this.isExpired(existing, now)) {
      if (existing.apiId !== input.apiId || existing.requestHash !== input.requestHash) {
        return { kind: 'conflict', code: 'IDEMPOTENCY_KEY_REUSED', record: existing };
      }
      if (existing.status === 'in_progress') {
        return { kind: 'in_progress', record: existing };
      }
      return { kind: 'replay', record: existing };
    }
    if (existing !== undefined) {
      await this.store.delete(input.idempotencyKey);
    }
    const record: IdempotencyRecord<TResult> = {
      key: input.idempotencyKey,
      apiId: input.apiId,
      requestHash: input.requestHash,
      status: 'in_progress',
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: new Date(now.getTime() + this.ttlMs).toISOString(),
    };
    await this.store.set(record);
    return { kind: 'new', record };
  }

  async complete(record: IdempotencyRecord<TResult>, result: TResult, receiptId?: string): Promise<IdempotencyRecord<TResult>> {
    const nowIso = this.clock().toISOString();
    const next: IdempotencyRecord<TResult> = {
      key: record.key,
      apiId: record.apiId,
      requestHash: record.requestHash,
      status: 'completed',
      createdAt: record.createdAt,
      updatedAt: nowIso,
      expiresAt: record.expiresAt,
      result,
    };
    if (receiptId !== undefined) next.receiptId = receiptId;
    await this.store.set(next);
    return next;
  }

  async fail(record: IdempotencyRecord<TResult>, error: IdempotencyFailure): Promise<IdempotencyRecord<TResult>> {
    const nowIso = this.clock().toISOString();
    const next: IdempotencyRecord<TResult> = {
      key: record.key,
      apiId: record.apiId,
      requestHash: record.requestHash,
      status: 'failed',
      createdAt: record.createdAt,
      updatedAt: nowIso,
      expiresAt: record.expiresAt,
      error,
    };
    await this.store.set(next);
    return next;
  }

  private isExpired(record: IdempotencyRecord<TResult>, now: Date): boolean {
    const expiresAt = Date.parse(record.expiresAt);
    return !Number.isFinite(expiresAt) || expiresAt <= now.getTime();
  }
}
