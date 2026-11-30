import { describe, expect, it } from 'vitest';
import {
  closeRemaining,
  createInMemoryDeps,
  type Clock,
  type ScheduleRecord,
} from './schedule.closeRemaining.handler.js';

const fixedClock: Clock = { now: () => new Date('2024-05-01T10:00:00.000Z') };

function seedSchedule(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    scheduleId: 'sch_001',
    tenantId: 'tenant_a',
    status: 'open',
    remainingSlots: 7,
    version: 3,
    updatedAt: '2024-04-30T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant_a',
    scheduleId: 'sch_001',
    operatorId: 'user_42',
    reason: 'closing before holiday',
    idempotencyKey: 'idem-close-001',
    ...overrides,
  };
}

function setup(record: ScheduleRecord = seedSchedule()) {
  const deps = createInMemoryDeps(undefined, fixedClock);
  deps.store.schedules.set(`${record.tenantId}::${record.scheduleId}`, record);
  return deps;
}

describe('schedule.closeRemaining', () => {
  it('closes remaining slots on the happy path', async () => {
    const deps = setup();
    const result = await closeRemaining(validRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('closed');
    expect(result.data.closedSlots).toBe(7);
    expect(result.data.remainingSlots).toBe(0);
    expect(result.data.version).toBe(4);
    expect(result.data.idempotentReplay).toBe(false);
    expect(result.data.updatedAt).toBe('2024-05-01T10:00:00.000Z');

    const stored = deps.store.schedules.get('tenant_a::sch_001');
    expect(stored?.status).toBe('closed');
    expect(stored?.remainingSlots).toBe(0);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = setup();

    const missing = await closeRemaining({ tenantId: 'tenant_a' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
      expect(missing.error.details?.errors).toBeInstanceOf(Array);
    }

    const badPattern = await closeRemaining(validRequest({ scheduleId: 'bad id!' }), deps);
    expect(badPattern.ok).toBe(false);
    if (!badPattern.ok) {
      expect(badPattern.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await closeRemaining('nope', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = setup();
    const first = await closeRemaining(validRequest(), deps);
    expect(first.ok).toBe(true);

    const second = await closeRemaining(validRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok || !first.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.closedSlots).toBe(first.data.closedSlots);

    const stored = deps.store.schedules.get('tenant_a::sch_001');
    expect(stored?.version).toBe(4);
  });

  it('returns SCHEDULE_NOT_FOUND for unknown schedule', async () => {
    const deps = createInMemoryDeps(undefined, fixedClock);
    const result = await closeRemaining(validRequest(), deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('SCHEDULE_NOT_FOUND');
    }
  });

  it('returns SCHEDULE_NOT_OPEN when schedule already closed', async () => {
    const deps = setup(seedSchedule({ status: 'closed', remainingSlots: 0 }));
    const result = await closeRemaining(validRequest(), deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('SCHEDULE_NOT_OPEN');
    }
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused for another schedule', async () => {
    const deps = setup();
    deps.store.schedules.set('tenant_a::sch_002', seedSchedule({ scheduleId: 'sch_002' }));

    const first = await closeRemaining(validRequest(), deps);
    expect(first.ok).toBe(true);

    const conflict = await closeRemaining(validRequest({ scheduleId: 'sch_002' }), deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
