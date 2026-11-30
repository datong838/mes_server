import { createHash } from 'node:crypto';

export type NotificationChannel = 'in_app' | 'email' | 'sms' | 'push';

export type NotificationScope = 'tenant' | 'org' | 'role' | 'user';

export interface PublishScopedRequest {
  tenantId: string;
  scope: NotificationScope;
  scopeId: string;
  channel: NotificationChannel;
  title: string;
  body: string;
  idempotencyKey: string;
  payload?: Record<string, unknown>;
}

export interface PublishScopedResponse {
  notificationId: string;
  tenantId: string;
  scope: NotificationScope;
  scopeId: string;
  channel: NotificationChannel;
  status: 'published';
  deduplicated: boolean;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'INVALID_SCOPE'
  | 'INVALID_CHANNEL'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface NotificationRecord {
  notificationId: string;
  tenantId: string;
  scope: NotificationScope;
  scopeId: string;
  channel: NotificationChannel;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  publishedAt: string;
}

export interface NotificationRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<NotificationRecord | null>;
  insert(record: NotificationRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  repo: NotificationRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const VALID_SCOPES: ReadonlySet<string> = new Set<NotificationScope>(['tenant', 'org', 'role', 'user']);
const VALID_CHANNELS: ReadonlySet<string> = new Set<NotificationChannel>(['in_app', 'email', 'sms', 'push']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return details === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, details } };
}

function validate(input: unknown): HandlerResult<PublishScopedRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be a JSON object');
  }
  const raw = input as Record<string, unknown>;

  const required: Array<keyof PublishScopedRequest> = [
    'tenantId',
    'scope',
    'scopeId',
    'channel',
    'title',
    'body',
    'idempotencyKey',
  ];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return fail('MISSING_FIELD', `field '${field}' is required and must be a non-empty string`, { field });
    }
  }

  const scope = raw['scope'] as string;
  if (!VALID_SCOPES.has(scope)) {
    return fail('INVALID_SCOPE', `unsupported scope '${scope}'`, { allowed: [...VALID_SCOPES] });
  }

  const channel = raw['channel'] as string;
  if (!VALID_CHANNELS.has(channel)) {
    return fail('INVALID_CHANNEL', `unsupported channel '${channel}'`, { allowed: [...VALID_CHANNELS] });
  }

  let payload: Record<string, unknown> = {};
  if (raw['payload'] !== undefined) {
    if (typeof raw['payload'] !== 'object' || raw['payload'] === null || Array.isArray(raw['payload'])) {
      return fail('INVALID_ARGUMENT', "field 'payload' must be a JSON object when provided", { field: 'payload' });
    }
    payload = { ...(raw['payload'] as Record<string, unknown>) };
  }

  return {
    ok: true,
    value: {
      tenantId: (raw['tenantId'] as string).trim(),
      scope: scope as NotificationScope,
      scopeId: (raw['scopeId'] as string).trim(),
      channel: channel as NotificationChannel,
      title: (raw['title'] as string).trim(),
      body: raw['body'] as string,
      idempotencyKey: (raw['idempotencyKey'] as string).trim(),
      payload,
    },
  };
}

function deriveNotificationId(tenantId: string, idempotencyKey: string): string {
  const digest = createHash('sha256').update(`${tenantId}\u0000${idempotencyKey}`).digest('hex');
  return `ntf_${digest.slice(0, 32)}`;
}

export function createPublishScopedHandler(deps: HandlerDeps) {
  return async function publishScoped(input: unknown): Promise<HandlerResult<PublishScopedResponse>> {
    const validated = validate(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;

    const existing = await deps.repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (existing !== null) {
      if (
        existing.scope !== req.scope ||
        existing.scopeId !== req.scopeId ||
        existing.channel !== req.channel
      ) {
        return fail(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used with different scope/channel',
          { idempotencyKey: req.idempotencyKey },
        );
      }
      return {
        ok: true,
        value: {
          notificationId: existing.notificationId,
          tenantId: existing.tenantId,
          scope: existing.scope,
          scopeId: existing.scopeId,
          channel: existing.channel,
          status: 'published',
          deduplicated: true,
          publishedAt: existing.publishedAt,
        },
      };
    }

    const publishedAt = deps.clock.now().toISOString();
    const record: NotificationRecord = {
      notificationId: deps.idGenerator.next(),
      tenantId: req.tenantId,
      scope: req.scope,
      scopeId: req.scopeId,
      channel: req.channel,
      title: req.title,
      body: req.body,
      payload: req.payload ?? {},
      idempotencyKey: req.idempotencyKey,
      publishedAt,
    };
    await deps.repo.insert(record);

    return {
      ok: true,
      value: {
        notificationId: record.notificationId,
        tenantId: record.tenantId,
        scope: record.scope,
        scopeId: record.scopeId,
        channel: record.channel,
        status: 'published',
        deduplicated: false,
        publishedAt: record.publishedAt,
      },
    };
  };
}

export function createInMemoryNotificationRepo(): NotificationRepo {
  const byKey = new Map<string, NotificationRecord>();
  const keyOf = (tenantId: string, idempotencyKey: string): string => `${tenantId}\u0000${idempotencyKey}`;
  return {
    async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<NotificationRecord | null> {
      return byKey.get(keyOf(tenantId, idempotencyKey)) ?? null;
    },
    async insert(record: NotificationRecord): Promise<void> {
      const key = keyOf(record.tenantId, record.idempotencyKey);
      if (byKey.has(key)) {
        throw new Error(`duplicate idempotency key: ${record.idempotencyKey}`);
      }
      byKey.set(key, record);
    },
  };
}

export function createSequentialIdGenerator(prefix = 'ntf'): IdGenerator {
  let counter = 0;
  return {
    next(): string {
      counter += 1;
      return `${prefix}_${counter.toString().padStart(8, '0')}`;
    },
  };
}

export function createFixedClock(iso: string): Clock {
  const fixed = new Date(iso);
  return { now: () => new Date(fixed.getTime()) };
}

export { deriveNotificationId };
