import { randomUUID } from 'node:crypto';

export interface ChannelRegisterRequest {
  channelCode: string;
  channelName: string;
  channelType: string;
  operatorId: string;
  idempotencyKey: string;
  remark?: string;
}

export interface ChannelRegisterResponse {
  channelId: string;
  channelCode: string;
  channelName: string;
  channelType: string;
  status: 'ACTIVE';
  createdAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_CHANNEL_CODE'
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

export interface ChannelRecord {
  channelId: string;
  channelCode: string;
  channelName: string;
  channelType: string;
  operatorId: string;
  status: 'ACTIVE';
  remark: string | null;
  createdAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ChannelRegisterResponse;
}

export interface ChannelRepo {
  findByCode(channelCode: string): Promise<ChannelRecord | null>;
  insert(record: ChannelRecord): Promise<void>;
}

export interface IdempotencyRepo {
  find(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface RegisterDeps {
  channelRepo: ChannelRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const CHANNEL_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,63}$/;
const CHANNEL_TYPE_PATTERN = /^[A-Z][A-Z0-9_]{1,31}$/;
const MAX_NAME_LENGTH = 128;
const MAX_REMARK_LENGTH = 512;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function fingerprintOf(req: ChannelRegisterRequest): string {
  return JSON.stringify([
    req.channelCode,
    req.channelName,
    req.channelType,
    req.operatorId,
    req.remark ?? null,
  ]);
}

export function validateRegisterRequest(
  input: unknown,
): HandlerResult<ChannelRegisterRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' },
    };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.channelCode)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'channelCode is required' },
    };
  }
  const channelCode = raw.channelCode.trim();
  if (!CHANNEL_CODE_PATTERN.test(channelCode)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'channelCode must match ^[A-Z0-9][A-Z0-9_-]{1,63}$',
        details: { channelCode },
      },
    };
  }

  if (!isNonEmptyString(raw.channelName)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'channelName is required' },
    };
  }
  const channelName = raw.channelName.trim();
  if (channelName.length > MAX_NAME_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `channelName must be at most ${MAX_NAME_LENGTH} characters`,
      },
    };
  }

  if (!isNonEmptyString(raw.channelType)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'channelType is required' },
    };
  }
  const channelType = raw.channelType.trim();
  if (!CHANNEL_TYPE_PATTERN.test(channelType)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'channelType must match ^[A-Z][A-Z0-9_]{1,31}$',
        details: { channelType },
      },
    };
  }

  if (!isNonEmptyString(raw.operatorId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required' },
    };
  }
  const operatorId = raw.operatorId.trim();

  if (!isNonEmptyString(raw.idempotencyKey)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required' },
    };
  }
  const idempotencyKey = raw.idempotencyKey.trim();
  if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      },
    };
  }

  let remark: string | undefined;
  if (raw.remark !== undefined && raw.remark !== null) {
    if (typeof raw.remark !== 'string') {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'remark must be a string' },
      };
    }
    const trimmed = raw.remark.trim();
    if (trimmed.length > MAX_REMARK_LENGTH) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `remark must be at most ${MAX_REMARK_LENGTH} characters`,
        },
      };
    }
    if (trimmed.length > 0) {
      remark = trimmed;
    }
  }

  const validated: ChannelRegisterRequest = {
    channelCode,
    channelName,
    channelType,
    operatorId,
    idempotencyKey,
  };
  if (remark !== undefined) {
    validated.remark = remark;
  }
  return { ok: true, data: validated };
}

export async function registerChannel(
  deps: RegisterDeps,
  req: ChannelRegisterRequest,
): Promise<HandlerResult<ChannelRegisterResponse>> {
  const fingerprint = fingerprintOf(req);

  const existingIdem = await deps.idempotencyRepo.find(req.idempotencyKey);
  if (existingIdem !== null) {
    if (existingIdem.requestFingerprint !== fingerprint) {
      return {
        ok: false,
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey reused with a different payload',
          details: { idempotencyKey: req.idempotencyKey },
        },
      };
    }
    return {
      ok: true,
      data: { ...existingIdem.response, idempotentReplay: true },
    };
  }

  const duplicate = await deps.channelRepo.findByCode(req.channelCode);
  if (duplicate !== null) {
    return {
      ok: false,
      error: {
        code: 'DUPLICATE_CHANNEL_CODE',
        message: 'channelCode already registered',
        details: { channelCode: req.channelCode },
      },
    };
  }

  const createdAt = deps.clock.now().toISOString();
  const record: ChannelRecord = {
    channelId: deps.idGenerator.next(),
    channelCode: req.channelCode,
    channelName: req.channelName,
    channelType: req.channelType,
    operatorId: req.operatorId,
    status: 'ACTIVE',
    remark: req.remark ?? null,
    createdAt,
  };

  await deps.channelRepo.insert(record);

  const response: ChannelRegisterResponse = {
    channelId: record.channelId,
    channelCode: record.channelCode,
    channelName: record.channelName,
    channelType: record.channelType,
    status: record.status,
    createdAt: record.createdAt,
    idempotentReplay: false,
  };

  await deps.idempotencyRepo.save({
    idempotencyKey: req.idempotencyKey,
    requestFingerprint: fingerprint,
    response,
  });

  return { ok: true, data: response };
}

export async function handleEnergyChannelRegister(
  deps: RegisterDeps,
  input: unknown,
): Promise<HandlerResult<ChannelRegisterResponse>> {
  const validated = validateRegisterRequest(input);
  if (!validated.ok) {
    return validated;
  }
  try {
    return await registerChannel(deps, validated.data);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message },
    };
  }
}

export function createInMemoryDeps(): RegisterDeps {
  const channels = new Map<string, ChannelRecord>();
  const idem = new Map<string, IdempotencyRecord>();
  return {
    channelRepo: {
      async findByCode(channelCode: string): Promise<ChannelRecord | null> {
        for (const record of channels.values()) {
          if (record.channelCode === channelCode) {
            return record;
          }
        }
        return null;
      },
      async insert(record: ChannelRecord): Promise<void> {
        channels.set(record.channelId, record);
      },
    },
    idempotencyRepo: {
      async find(idempotencyKey: string): Promise<IdempotencyRecord | null> {
        return idem.get(idempotencyKey) ?? null;
      },
      async save(record: IdempotencyRecord): Promise<void> {
        idem.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => randomUUID() },
  };
}
