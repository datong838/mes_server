import { randomUUID } from 'node:crypto';

export type PublishCalendarStatus = 'draft' | 'published' | 'archived';

export interface PublishCalendarRequest {
  calendarId: string;
  version: number;
  publishAt?: string;
  operatorId: string;
  idempotencyKey: string;
  note?: string;
}

export interface PublishCalendarResponse {
  calendarId: string;
  version: number;
  status: PublishCalendarStatus;
  publishedAt: string;
  publishId: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CALENDAR_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'ALREADY_PUBLISHED'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface CalendarRecord {
  calendarId: string;
  version: number;
  status: PublishCalendarStatus;
  publishedAt: string | null;
}

export interface PublishRecord {
  publishId: string;
  calendarId: string;
  version: number;
  idempotencyKey: string;
  operatorId: string;
  publishedAt: string;
  note?: string;
}

export interface CalendarRepo {
  findById(calendarId: string): Promise<CalendarRecord | null>;
  markPublished(calendarId: string, version: number, publishedAt: string): Promise<void>;
}

export interface PublishRepo {
  findByIdempotencyKey(idempotencyKey: string): Promise<PublishRecord | null>;
  insert(record: PublishRecord): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface HandlerDeps {
  calendarRepo: CalendarRepo;
  publishRepo: PublishRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
}

const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_8601_RE.test(value)) return false;
  const ts = Date.parse(value);
  return Number.isFinite(ts);
}

export function validateRequest(input: unknown): HandlerResult<PublishCalendarRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.calendarId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'calendarId is required', details: { field: 'calendarId' } } };
  }
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'version must be a positive integer', details: { field: 'version' } } };
  }
  if (!isNonEmptyString(raw.operatorId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'operatorId is required', details: { field: 'operatorId' } } };
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey is required', details: { field: 'idempotencyKey' } } };
  }
  if (raw.publishAt !== undefined) {
    if (typeof raw.publishAt !== 'string' || !isValidIsoDate(raw.publishAt)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'publishAt must be an ISO-8601 datetime', details: { field: 'publishAt' } } };
    }
  }
  if (raw.note !== undefined && typeof raw.note !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'note must be a string', details: { field: 'note' } } };
  }

  const req: PublishCalendarRequest = {
    calendarId: raw.calendarId,
    version: raw.version,
    operatorId: raw.operatorId,
    idempotencyKey: raw.idempotencyKey,
  };
  if (typeof raw.publishAt === 'string') req.publishAt = raw.publishAt;
  if (typeof raw.note === 'string') req.note = raw.note;
  return { ok: true, data: req };
}

export interface PublishCalendarService {
  publish(input: unknown): Promise<HandlerResult<PublishCalendarResponse>>;
}

export function createPublishCalendarService(deps: HandlerDeps): PublishCalendarService {
  const clock: Clock = deps.clock ?? { now: () => new Date() };
  const idGenerator: IdGenerator = deps.idGenerator ?? { next: () => randomUUID() };

  return {
    async publish(input: unknown): Promise<HandlerResult<PublishCalendarResponse>> {
      const validated = validateRequest(input);
      if (!validated.ok) return validated;
      const req = validated.data;

      const existing = await deps.publishRepo.findByIdempotencyKey(req.idempotencyKey);
      if (existing) {
        if (existing.calendarId !== req.calendarId || existing.version !== req.version) {
          return {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'idempotencyKey already used for a different publish request',
              details: { idempotencyKey: req.idempotencyKey },
            },
          };
        }
        return {
          ok: true,
          data: {
            calendarId: existing.calendarId,
            version: existing.version,
            status: 'published',
            publishedAt: existing.publishedAt,
            publishId: existing.publishId,
            idempotentReplay: true,
          },
        };
      }

      const calendar = await deps.calendarRepo.findById(req.calendarId);
      if (!calendar) {
        return {
          ok: false,
          error: { code: 'CALENDAR_NOT_FOUND', message: 'calendar not found', details: { calendarId: req.calendarId } },
        };
      }
      if (calendar.version !== req.version) {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: 'calendar version mismatch',
            details: { expected: calendar.version, actual: req.version },
          },
        };
      }
      if (calendar.status === 'published') {
        return {
          ok: false,
          error: {
            code: 'ALREADY_PUBLISHED',
            message: 'calendar already published',
            details: { calendarId: req.calendarId, version: req.version },
          },
        };
      }

      const publishedAt = req.publishAt ?? clock.now().toISOString();
      const publishId = idGenerator.next();

      await deps.calendarRepo.markPublished(req.calendarId, req.version, publishedAt);
      const record: PublishRecord = {
        publishId,
        calendarId: req.calendarId,
        version: req.version,
        idempotencyKey: req.idempotencyKey,
        operatorId: req.operatorId,
        publishedAt,
      };
      if (req.note !== undefined) record.note = req.note;
      await deps.publishRepo.insert(record);

      return {
        ok: true,
        data: {
          calendarId: req.calendarId,
          version: req.version,
          status: 'published',
          publishedAt,
          publishId,
          idempotentReplay: false,
        },
      };
    },
  };
}

export async function handlePublishCalendar(
  deps: HandlerDeps,
  input: unknown,
): Promise<HandlerResult<PublishCalendarResponse>> {
  const service = createPublishCalendarService(deps);
  return service.publish(input);
}
