import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  noticeId: string;
  idempotencyKey: string;
  expectedVersion: number;
  patch: {
    title?: string;
    body?: string;
    channel?: string;
  };
  operatorId: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  noticeId: string;
  version: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOTICE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface HandlerSuccess {
  ok: true;
  data: ReviseDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface NoticeRecord {
  noticeId: string;
  version: number;
  title: string;
  body: string;
  channel: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  requestFingerprint: string;
  response: ReviseDraftResponse;
}

export interface NoticeRepo {
  findById(noticeId: string): Promise<NoticeRecord | null>;
  update(record: NoticeRecord): Promise<NoticeRecord>;
}

export interface IdempotencyRepo {
  find(idempotencyKey: string): Promise<IdempotencyRecord | null>;
  save(record: IdempotencyRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface HandlerDeps {
  noticeRepo: NoticeRepo;
  idempotencyRepo: IdempotencyRepo;
  clock: Clock;
  idGenerator: () => string;
}

const MAX_TITLE_LEN = 200;
const MAX_BODY_LEN = 20000;
const MAX_CHANNEL_LEN = 64;
const MAX_KEY_LEN = 128;

function isNonEmptyString(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: ErrorCode, message: string): HandlerError {
  return { ok: false, code, message };
}

function fingerprint(req: ReviseDraftRequest): string {
  const patch = req.patch;
  return JSON.stringify({
    noticeId: req.noticeId,
    expectedVersion: req.expectedVersion,
    operatorId: req.operatorId,
    title: patch.title ?? null,
    body: patch.body ?? null,
    channel: patch.channel ?? null,
  });
}

export function validateRequest(raw: unknown): { ok: true; value: ReviseDraftRequest } | HandlerError {
  if (!isPlainObject(raw)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const noticeId = raw['noticeId'];
  if (!isNonEmptyString(noticeId, 128)) {
    return fail('INVALID_ARGUMENT', 'noticeId is required and must be a non-empty string <= 128 chars');
  }
  const idempotencyKey = raw['idempotencyKey'];
  if (!isNonEmptyString(idempotencyKey, MAX_KEY_LEN)) {
    return fail('INVALID_ARGUMENT', 'idempotencyKey is required and must be a non-empty string <= 128 chars');
  }
  const operatorId = raw['operatorId'];
  if (!isNonEmptyString(operatorId, 128)) {
    return fail('INVALID_ARGUMENT', 'operatorId is required and must be a non-empty string <= 128 chars');
  }
  const expectedVersion = raw['expectedVersion'];
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return fail('INVALID_ARGUMENT', 'expectedVersion must be a positive integer');
  }
  const rawPatch = raw['patch'];
  if (!isPlainObject(rawPatch)) {
    return fail('INVALID_ARGUMENT', 'patch must be an object');
  }
  const patch: ReviseDraftRequest['patch'] = {};
  if (rawPatch['title'] !== undefined) {
    if (!isNonEmptyString(rawPatch['title'], MAX_TITLE_LEN)) {
      return fail('INVALID_ARGUMENT', 'patch.title must be a non-empty string <= 200 chars');
    }
    patch.title = rawPatch['title'];
  }
  if (rawPatch['body'] !== undefined) {
    if (!isNonEmptyString(rawPatch['body'], MAX_BODY_LEN)) {
      return fail('INVALID_ARGUMENT', 'patch.body must be a non-empty string <= 20000 chars');
    }
    patch.body = rawPatch['body'];
  }
  if (rawPatch['channel'] !== undefined) {
    if (!isNonEmptyString(rawPatch['channel'], MAX_CHANNEL_LEN)) {
      return fail('INVALID_ARGUMENT', 'patch.channel must be a non-empty string <= 64 chars');
    }
    patch.channel = rawPatch['channel'];
  }
  if (patch.title === undefined && patch.body === undefined && patch.channel === undefined) {
    return fail('INVALID_ARGUMENT', 'patch must contain at least one of title/body/channel');
  }
  return {
    ok: true,
    value: {
      noticeId,
      idempotencyKey,
      expectedVersion,
      patch,
      operatorId,
    },
  };
}

export function createHandler(deps: HandlerDeps) {
  return async function handler(raw: unknown): Promise<HandlerResult> {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.value;
    const fp = fingerprint(req);

    try {
      const existing = await deps.idempotencyRepo.find(req.idempotencyKey);
      if (existing) {
        if (existing.requestFingerprint !== fp) {
          return fail('IDEMPOTENCY_CONFLICT', 'idempotencyKey reused with different payload');
        }
        return { ok: true, data: existing.response };
      }

      const current = await deps.noticeRepo.findById(req.noticeId);
      if (!current) {
        return fail('NOTICE_NOT_FOUND', `notice ${req.noticeId} not found`);
      }
      if (current.version !== req.expectedVersion) {
        return fail(
          'VERSION_CONFLICT',
          `expected version ${req.expectedVersion} but current is ${current.version}`,
        );
      }

      const nextTitle = req.patch.title ?? current.title;
      const nextBody = req.patch.body ?? current.body;
      const nextChannel = req.patch.channel ?? current.channel;
      const unchanged =
        nextTitle === current.title && nextBody === current.body && nextChannel === current.channel;

      const now = deps.clock.now();
      const revisedAt = now.toISOString();

      let version = current.version;
      if (!unchanged) {
        const updated = await deps.noticeRepo.update({
          noticeId: current.noticeId,
          version: current.version + 1,
          title: nextTitle,
          body: nextBody,
          channel: nextChannel,
          updatedAt: revisedAt,
        });
        version = updated.version;
      }

      const response: ReviseDraftResponse = {
        receiptId: deps.idGenerator(),
        idempotencyKey: req.idempotencyKey,
        resultKind: unchanged ? 'unchanged' : 'revised',
        noticeId: current.noticeId,
        version,
        revisedAt,
      };

      await deps.idempotencyRepo.save({
        idempotencyKey: req.idempotencyKey,
        requestFingerprint: fp,
        response,
      });

      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export function createInMemoryDeps(): HandlerDeps {
  const notices = new Map<string, NoticeRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();
  return {
    noticeRepo: {
      async findById(noticeId: string): Promise<NoticeRecord | null> {
        const found = notices.get(noticeId);
        return found ? { ...found } : null;
      },
      async update(record: NoticeRecord): Promise<NoticeRecord> {
        notices.set(record.noticeId, { ...record });
        return { ...record };
      },
    },
    idempotencyRepo: {
      async find(idempotencyKey: string): Promise<IdempotencyRecord | null> {
        const found = idempotency.get(idempotencyKey);
        return found ? { ...found, response: { ...found.response } } : null;
      },
      async save(record: IdempotencyRecord): Promise<void> {
        idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: () => randomUUID(),
  };
}

const defaultHandler = createHandler(createInMemoryDeps());

export async function handler(req: unknown): Promise<HandlerResult> {
  return defaultHandler(req);
}

export default handler;
