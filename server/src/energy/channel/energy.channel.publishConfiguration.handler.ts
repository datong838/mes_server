import { randomUUID } from 'node:crypto';

export type PublishConfigurationStatus = 'published' | 'superseded';

export interface PublishConfigurationRequest {
  readonly channelId: string;
  readonly configurationId: string;
  readonly version: number;
  readonly payload: Record<string, unknown>;
  readonly operatorId: string;
  readonly requestId: string;   // 校验器有 auto- 兜底，必填
}

export interface PublishConfigurationResponse {
  readonly publishId: string;
  readonly channelId: string;
  readonly configurationId: string;
  readonly version: number;
  readonly status: PublishConfigurationStatus;
  readonly publishedAt: string;
  readonly idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CHANNEL_NOT_FOUND'
  | 'CONFIGURATION_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HandlerError };

export interface ChannelRecord {
  readonly channelId: string;
  readonly tenantId: string;
  readonly active: boolean;
}

export interface ConfigurationRecord {
  readonly configurationId: string;
  readonly channelId: string;
  readonly version: number;
  readonly payload: Record<string, unknown>;
}

export interface PublishRecord {
  readonly publishId: string;
  readonly channelId: string;
  readonly configurationId: string;
  readonly version: number;
  readonly status: PublishConfigurationStatus;
  readonly publishedAt: string;
  readonly operatorId: string;
  readonly requestId: string;
}

export interface ChannelRepo {
  findChannel(channelId: string): Promise<ChannelRecord | null>;
}

export interface ConfigurationRepo {
  findConfiguration(configurationId: string): Promise<ConfigurationRecord | null>;
}

export interface PublishRepo {
  findByRequestId(requestId: string): Promise<PublishRecord | null>;
  findLatestByChannel(channelId: string): Promise<PublishRecord | null>;
  savePublish(record: PublishRecord): Promise<void>;
  markSuperseded(publishId: string): Promise<void>;
}

export interface PublishConfigurationDeps {
  readonly channelRepo: ChannelRepo;
  readonly configurationRepo: ConfigurationRepo;
  readonly publishRepo: PublishRepo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const CHANNEL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CONFIGURATION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const OPERATOR_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return details === undefined ? { ok: false, error: { code, message } } : { ok: false, error: { code, message, details } };
}

function validateRequest(input: unknown): HandlerResult<PublishConfigurationRequest> {
  if (!isPlainObject(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const channelId = input['channelId'];
  if (typeof channelId !== 'string' || !CHANNEL_ID_PATTERN.test(channelId)) {
    return fail('INVALID_ARGUMENT', 'channelId is invalid', { field: 'channelId' });
  }
  const configurationId = input['configurationId'];
  if (typeof configurationId !== 'string' || !CONFIGURATION_ID_PATTERN.test(configurationId)) {
    return fail('INVALID_ARGUMENT', 'configurationId is invalid', { field: 'configurationId' });
  }
  const version = input['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return fail('INVALID_ARGUMENT', 'version must be a positive integer', { field: 'version' });
  }
  const payload = input['payload'];
  if (!isPlainObject(payload)) {
    return fail('INVALID_ARGUMENT', 'payload must be a plain object', { field: 'payload' });
  }
  const operatorId = input['operatorId'];
  if (typeof operatorId !== 'string' || !OPERATOR_ID_PATTERN.test(operatorId)) {
    return fail('INVALID_ARGUMENT', 'operatorId is invalid', { field: 'operatorId' });
  }
  const rawRequestId = input['requestId'];
  if (rawRequestId !== undefined && (typeof rawRequestId !== 'string' || !REQUEST_ID_PATTERN.test(rawRequestId))) {
    return fail('INVALID_ARGUMENT', 'requestId is invalid', { field: 'requestId' });
  }
  const requestId = typeof rawRequestId === 'string' ? rawRequestId : `auto-${randomUUID()}`;
  return {
    ok: true,
    value: { channelId, configurationId, version, payload, operatorId, requestId },
  };
}

function toResponse(record: PublishRecord, idempotentReplay: boolean): PublishConfigurationResponse {
  return {
    publishId: record.publishId,
    channelId: record.channelId,
    configurationId: record.configurationId,
    version: record.version,
    status: record.status,
    publishedAt: record.publishedAt,
    idempotentReplay,
  };
}

function sameRequest(record: PublishRecord, req: PublishConfigurationRequest): boolean {
  return (
    record.channelId === req.channelId &&
    record.configurationId === req.configurationId &&
    record.version === req.version &&
    record.operatorId === req.operatorId
  );
}

export async function publishConfiguration(
  deps: PublishConfigurationDeps,
  input: unknown,
): Promise<HandlerResult<PublishConfigurationResponse>> {
  const validated = validateRequest(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  try {
    const existing = await deps.publishRepo.findByRequestId(req.requestId);
    if (existing !== null) {
      if (!sameRequest(existing, req)) {
        return fail('IDEMPOTENCY_CONFLICT', 'requestId already used with different parameters', {
          requestId: req.requestId,
        });
      }
      return { ok: true, value: toResponse(existing, true) };
    }

    const channel = await deps.channelRepo.findChannel(req.channelId);
    if (channel === null || !channel.active) {
      return fail('CHANNEL_NOT_FOUND', 'channel not found or inactive', { channelId: req.channelId });
    }

    const configuration = await deps.configurationRepo.findConfiguration(req.configurationId);
    if (configuration === null || configuration.channelId !== req.channelId) {
      return fail('CONFIGURATION_NOT_FOUND', 'configuration not found for channel', {
        configurationId: req.configurationId,
        channelId: req.channelId,
      });
    }

    if (configuration.version !== req.version) {
      return fail('VERSION_CONFLICT', 'configuration version mismatch', {
        expectedVersion: configuration.version,
        providedVersion: req.version,
      });
    }

    const latest = await deps.publishRepo.findLatestByChannel(req.channelId);
    if (latest !== null && latest.status === 'published') {
      if (latest.version > req.version) {
        return fail('VERSION_CONFLICT', 'a newer version is already published', {
          publishedVersion: latest.version,
          providedVersion: req.version,
        });
      }
      if (latest.version === req.version && latest.configurationId === req.configurationId) {
        return { ok: true, value: toResponse(latest, true) };
      }
      await deps.publishRepo.markSuperseded(latest.publishId);
    }

    const record: PublishRecord = {
      publishId: newId(),
      channelId: req.channelId,
      configurationId: req.configurationId,
      version: req.version,
      status: 'published',
      publishedAt: now().toISOString(),
      operatorId: req.operatorId,
      requestId: req.requestId ?? '',
    };
    await deps.publishRepo.savePublish(record);
    return { ok: true, value: toResponse(record, false) };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return fail('INTERNAL_ERROR', message);
  }
}

export interface InMemoryStore {
  channels: Map<string, ChannelRecord>;
  configurations: Map<string, ConfigurationRecord>;
  publishes: Map<string, PublishRecord>;
}

export function createInMemoryDeps(store: InMemoryStore, options?: { now?: () => Date; newId?: () => string }): PublishConfigurationDeps {
  return {
    channelRepo: {
      async findChannel(channelId: string): Promise<ChannelRecord | null> {
        return store.channels.get(channelId) ?? null;
      },
    },
    configurationRepo: {
      async findConfiguration(configurationId: string): Promise<ConfigurationRecord | null> {
        return store.configurations.get(configurationId) ?? null;
      },
    },
    publishRepo: {
      async findByRequestId(requestId: string): Promise<PublishRecord | null> {
        for (const record of store.publishes.values()) {
          if (record.requestId === requestId) {
            return record;
          }
        }
        return null;
      },
      async findLatestByChannel(channelId: string): Promise<PublishRecord | null> {
        let latest: PublishRecord | null = null;
        for (const record of store.publishes.values()) {
          if (record.channelId !== channelId) {
            continue;
          }
          if (latest === null || record.version > latest.version) {
            latest = record;
          }
        }
        return latest;
      },
      async savePublish(record: PublishRecord): Promise<void> {
        store.publishes.set(record.publishId, record);
      },
      async markSuperseded(publishId: string): Promise<void> {
        const current = store.publishes.get(publishId);
        if (current !== undefined) {
          store.publishes.set(publishId, { ...current, status: 'superseded' });
        }
      },
    },
    ...(options?.now !== undefined ? { now: options.now } : {}),
    ...(options?.newId !== undefined ? { newId: options.newId } : {}),
  };
}
