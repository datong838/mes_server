import { describe, it, expect, beforeEach } from 'vitest';
import {
  createPublishCalendarService,
  validateRequest,
  type CalendarRecord,
  type PublishRecord,
  type CalendarRepo,
  type PublishRepo,
  type HandlerDeps,
} from './resource.publishCalendar.handler.js';

class InMemoryCalendarRepo implements CalendarRepo {
  private store = new Map<string, CalendarRecord>();

  seed(record: CalendarRecord): void {
    this.store.set(record.calendarId, { ...record });
  }

  async findById(calendarId: string): Promise<CalendarRecord | null> {
    const found = this.store.get(calendarId);
    return found ? { ...found } : null;
  }

  async markPublished(calendarId: string, version: number, publishedAt: string): Promise<void> {
    const found = this.store.get(calendarId);
    if (!found) throw new Error('calendar missing');
    if (found.version !== version) throw new Error('version mismatch');
    this.store.set(calendarId, { ...found, status: 'published', publishedAt });
  }
}

class InMemoryPublishRepo implements PublishRepo {
  private store = new Map<string, PublishRecord>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<PublishRecord | null> {
    const found = this.store.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async insert(record: PublishRecord): Promise<void> {
    if (this.store.has(record.idempotencyKey)) throw new Error('duplicate idempotency key');
    this.store.set(record.idempotencyKey, { ...record });
  }
}

function buildDeps(): { deps: HandlerDeps; calendarRepo: InMemoryCalendarRepo; publishRepo: InMemoryPublishRepo } {
  const calendarRepo = new InMemoryCalendarRepo();
  const publishRepo = new InMemoryPublishRepo();
  let seq = 0;
  const deps: HandlerDeps = {
    calendarRepo,
    publishRepo,
    clock: { now: () => new Date('2024-06-01T00:00:00.000Z') },
    idGenerator: { next: () => `pub-${++seq}` },
  };
  return { deps, calendarRepo, publishRepo };
}

const validRequest = {
  calendarId: 'cal-1',
  version: 3,
  operatorId: 'user-9',
  idempotencyKey: 'idem-abc',
  note: 'go live',
};

describe('resource.publishCalendar', () => {
  let ctx: ReturnType<typeof buildDeps>;

  beforeEach(() => {
    ctx = buildDeps();
    ctx.calendarRepo.seed({ calendarId: 'cal-1', version: 3, status: 'draft', publishedAt: null });
  });

  it('publishes a draft calendar on the happy path', async () => {
    const service = createPublishCalendarService(ctx.deps);
    const result = await service.publish(validRequest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.calendarId).toBe('cal-1');
    expect(result.data.version).toBe(3);
    expect(result.data.status).toBe('published');
    expect(result.data.publishedAt).toBe('2024-06-01T00:00:00.000Z');
    expect(result.data.publishId).toBe('pub-1');
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await ctx.calendarRepo.findById('cal-1');
    expect(stored?.status).toBe('published');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const service = createPublishCalendarService(ctx.deps);

    const missing = await service.publish({ calendarId: 'cal-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await service.publish({ ...validRequest, version: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const badDate = await service.publish({ ...validRequest, publishAt: 'not-a-date' });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.error.code).toBe('INVALID_ARGUMENT');

    const notObject = validateRequest(null);
    expect(notObject.ok).toBe(false);
  });

  it('replays idempotently on duplicate submission', async () => {
    const service = createPublishCalendarService(ctx.deps);
    const first = await service.publish(validRequest);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await service.publish(validRequest);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.publishId).toBe(first.data.publishId);
    expect(second.data.publishedAt).toBe(first.data.publishedAt);
  });

  it('returns VERSION_CONFLICT when version mismatches', async () => {
    const service = createPublishCalendarService(ctx.deps);
    const result = await service.publish({ ...validRequest, version: 99 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('VERSION_CONFLICT');
  });

  it('returns CALENDAR_NOT_FOUND for unknown calendar', async () => {
    const service = createPublishCalendarService(ctx.deps);
    const result = await service.publish({ ...validRequest, calendarId: 'missing' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CALENDAR_NOT_FOUND');
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused for different request', async () => {
    const service = createPublishCalendarService(ctx.deps);
    const first = await service.publish(validRequest);
    expect(first.ok).toBe(true);

    const conflict = await service.publish({ ...validRequest, version: 4 });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
