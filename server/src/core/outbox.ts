import { randomUUID } from 'node:crypto';
import { hashPayload } from './receipt.js';
import type { JsonValue } from './validate.js';

export type OutboxStatus = 'pending' | 'processing' | 'published' | 'dead';

export interface OutboxEvent<TPayload = JsonValue> {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: TPayload;
  status: OutboxStatus;
  idempotencyKey: string;
  attempts: number;
  availableAt: string;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  lastError?: string;
}

export interface EnqueueOutboxInput<TPayload = JsonValue> {
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: TPayload;
  idempotencyKey?: string;
  availableAt?: Date | string;
  id?: string;
  now?: Date | string;
}

export interface OutboxStore<TPayload = JsonValue> {
  insert(event: OutboxEvent<TPayload>): Promise<void>;
  get(id: string): Promise<OutboxEvent<TPayload> | undefined>;
  update(event: OutboxEvent<TPayload>): Promise<void>;
  findByIdempotencyKey(key: string): Promise<OutboxEvent<TPayload> | undefined>;
  listReady(nowIso: string, limit: number): Promise<OutboxEvent<TPayload>[]>;
  findByAggregate(aggregateType: string, aggregateId: string): Promise<OutboxEvent<TPayload>[]>;
  all(): Promise<OutboxEvent<TPayload>[]>;
}

export class InMemoryOutboxStore<TPayload = JsonValue> implements OutboxStore<TPayload> {
  private readonly events = new Map<string, OutboxEvent<TPayload>>();

  async insert(event: OutboxEvent<TPayload>): Promise<void> {
    this.events.set(event.id, { ...event });
  }

  async get(id: string): Promise<OutboxEvent<TPayload> | undefined> {
    const event = this.events.get(id);
    return event === undefined ? undefined : { ...event };
  }

  async update(event: OutboxEvent<TPayload>): Promise<void> {
    if (!this.events.has(event.id)) {
      throw new OutboxException('OUTBOX_EVENT_NOT_FOUND', `outbox event ${event.id} not found`);
    }
    this.events.set(event.id, { ...event });
  }

  async findByIdempotencyKey(key: string): Promise<OutboxEvent<TPayload> | undefined> {
    for (const event of this.events.values()) {
      if (event.idempotencyKey === key) return { ...event };
    }
    return undefined;
  }

  async listReady(nowIso: string, limit: number): Promise<OutboxEvent<TPayload>[]> {
    const now = Date.parse(nowIso);
    return [...this.events.values()]
      .filter((event) => event.status === 'pending' && Date.parse(event.availableAt) <= now)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
      .slice(0, limit)
      .map((event) => ({ ...event }));
  }

  async findByAggregate(aggregateType: string, aggregateId: string): Promise<OutboxEvent<TPayload>[]> {
    return [...this.events.values()]
      .filter((event) => event.aggregateType === aggregateType && event.aggregateId === aggregateId)
      .map((event) => ({ ...event }));
  }

  async all(): Promise<OutboxEvent<TPayload>[]> {
    return [...this.events.values()].map((event) => ({ ...event }));
  }
}

export interface OutboxServiceOptions<TPayload = JsonValue> {
  store?: OutboxStore<TPayload>;
  maxAttempts?: number;
  retryDelayMs?: number;
  leaseMs?: number;
  now?: () => Date;
}

export interface PublishReadyResult {
  claimed: number;
  published: number;
  failed: number;
}

export type OutboxHandler<TPayload = JsonValue> = (event: OutboxEvent<TPayload>) => void | Promise<void>;

export class OutboxException extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OutboxException';
    this.code = code;
  }
}

function assertNonEmpty(value: string, field: string): void {
  if (value.length === 0) {
    throw new OutboxException('OUTBOX_INVALID_INPUT', `${field} must be non-empty`);
  }
}

function resolveDate(value: Date | string): Date {
  return typeof value === 'string' ? new Date(value) : new Date(value.getTime());
}

function toIso(value: Date | string): string {
  const date = resolveDate(value);
  if (Number.isNaN(date.getTime())) {
    throw new OutboxException('OUTBOX_INVALID_TIME', 'time must be a valid date');
  }
  return date.toISOString();
}

export class OutboxService<TPayload = JsonValue> {
  private readonly store: OutboxStore<TPayload>;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly leaseMs: number;
  private readonly clock: () => Date;

  constructor(options: OutboxServiceOptions<TPayload> = {}) {
    this.store = options.store ?? new InMemoryOutboxStore<TPayload>();
    this.maxAttempts = options.maxAttempts ?? 5;
    this.retryDelayMs = options.retryDelayMs ?? 60_000;
    this.leaseMs = options.leaseMs ?? 30_000;
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new OutboxException('OUTBOX_INVALID_OPTIONS', 'maxAttempts must be a positive integer');
    }
    if (!Number.isFinite(this.retryDelayMs) || this.retryDelayMs < 0) {
      throw new OutboxException('OUTBOX_INVALID_OPTIONS', 'retryDelayMs must be zero or greater');
    }
    if (!Number.isFinite(this.leaseMs) || this.leaseMs <= 0) {
      throw new OutboxException('OUTBOX_INVALID_OPTIONS', 'leaseMs must be positive');
    }
    this.clock = options.now ?? (() => new Date());
  }

  async enqueue(input: EnqueueOutboxInput<TPayload>): Promise<OutboxEvent<TPayload>> {
    assertNonEmpty(input.aggregateType, 'aggregateType');
    assertNonEmpty(input.aggregateId, 'aggregateId');
    assertNonEmpty(input.eventType, 'eventType');
    const nowIso = toIso(input.now ?? this.clock());
    const availableAt = input.availableAt === undefined ? nowIso : toIso(input.availableAt);
    const idempotencyKey = input.idempotencyKey === undefined || input.idempotencyKey.length === 0
      ? hashPayload({ aggregateType: input.aggregateType, aggregateId: input.aggregateId, eventType: input.eventType, payload: input.payload })
      : input.idempotencyKey;
    const existing = await this.store.findByIdempotencyKey(idempotencyKey);
    if (existing !== undefined) {
      const sameTarget = existing.aggregateType === input.aggregateType
        && existing.aggregateId === input.aggregateId
        && existing.eventType === input.eventType;
      if (!sameTarget || hashPayload(existing.payload) !== hashPayload(input.payload)) {
        throw new OutboxException('OUTBOX_IDEMPOTENCY_CONFLICT', 'idempotency key already used for a different event');
      }
      return existing;
    }
    if (input.id !== undefined) {
      const existingById = await this.store.get(input.id);
      if (existingById !== undefined) return existingById;
    }
    const event: OutboxEvent<TPayload> = {
      id: input.id ?? randomUUID(),
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      eventType: input.eventType,
      payload: input.payload,
      status: 'pending',
      idempotencyKey,
      attempts: 0,
      availableAt,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await this.store.insert(event);
    return event;
  }

  async claimReady(limit = 10, now?: Date | string): Promise<OutboxEvent<TPayload>[]> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new OutboxException('OUTBOX_INVALID_LIMIT', 'limit must be a positive integer');
    }
    const nowDate = now === undefined ? this.clock() : resolveDate(now);
    if (Number.isNaN(nowDate.getTime())) {
      throw new OutboxException('OUTBOX_INVALID_TIME', 'time must be a valid date');
    }
    const nowIso = nowDate.toISOString();
    const events = await this.store.listReady(nowIso, limit);
    const claimed: OutboxEvent<TPayload>[] = [];
    for (const event of events) {
      const next: OutboxEvent<TPayload> = {
        ...event,
        status: 'processing',
        attempts: event.attempts + 1,
        updatedAt: nowIso,
        availableAt: new Date(nowDate.getTime() + this.leaseMs).toISOString(),
      };
      await this.store.update(next);
      claimed.push(next);
    }
    return claimed;
  }

  async markPublished(event: OutboxEvent<TPayload>, now?: Date | string): Promise<OutboxEvent<TPayload>> {
    const nowIso = now === undefined ? this.clock().toISOString() : toIso(now);
    const next: OutboxEvent<TPayload> = {
      ...event,
      status: 'published',
      updatedAt: nowIso,
      publishedAt: nowIso,
    };
    await this.store.update(next);
    return next;
  }

  async markFailed(event: OutboxEvent<TPayload>, error: string, now?: Date | string): Promise<OutboxEvent<TPayload>> {
    const nowDate = now === undefined ? this.clock() : resolveDate(now);
    if (Number.isNaN(nowDate.getTime())) {
      throw new OutboxException('OUTBOX_INVALID_TIME', 'time must be a valid date');
    }
    const nowIso = nowDate.toISOString();
    const status: OutboxStatus = event.attempts >= this.maxAttempts ? 'dead' : 'pending';
    const next: OutboxEvent<TPayload> = {
      ...event,
      status,
      updatedAt: nowIso,
      lastError: error,
      availableAt: new Date(nowDate.getTime() + this.retryDelayMs).toISOString(),
    };
    await this.store.update(next);
    return next;
  }

  async publishReady(handler: OutboxHandler<TPayload>, options: { limit?: number; now?: Date | string } = {}): Promise<PublishReadyResult> {
    const claimed = await this.claimReady(options.limit ?? 10, options.now);
    let published = 0;
    let failed = 0;
    for (const event of claimed) {
      try {
        await handler(event);
        await this.markPublished(event);
        published += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.markFailed(event, message);
        failed += 1;
      }
    }
    return { claimed: claimed.length, published, failed };
  }
}
