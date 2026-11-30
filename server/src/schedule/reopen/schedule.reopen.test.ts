import { describe, expect, it } from 'vitest';
import {
  createInMemoryScheduleRepo,
  isScheduleError,
  reopenSchedule,
  type ReopenDeps,
  type ScheduleRecord,
} from './schedule.reopen.handler.js';

function seedRecord(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'sch-1',
    tenantId: 't-1',
    title: 'Weekly plan',
    status: 'published',
    version: 3,
    reopenedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed: ScheduleRecord[] = [seedRecord()]): ReopenDeps {
  return {
    repo: createInMemoryScheduleRepo(seed),
    now: () => new Date('2024-06-01T12:00:00.000Z'),
  };
}

describe('schedule.reopen', () => {
  it('reopens a published schedule (happy path)', async () => {
    const deps = makeDeps();
    const result = await reopenSchedule(deps, {
      tenantId: 't-1',
      scheduleId: 'sch-1',
      reason: 'client requested change',
      idempotencyKey: 'idem-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('reopened');
    expect(result.value.version).toBe(4);
    expect(result.value.reopenedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(result.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    const result = await reopenSchedule(deps, { tenantId: '', scheduleId: 'sch-1', reason: 'x', idempotencyKey: 'k' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(isScheduleError(result.error)).toBe(true);
    expect(result.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await reopenSchedule(deps, null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = makeDeps();
    const payload = {
      tenantId: 't-1',
      scheduleId: 'sch-1',
      reason: 'retry',
      idempotencyKey: 'idem-dup',
    };
    const first = await reopenSchedule(deps, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await reopenSchedule(deps, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(first.value.version);
  });

  it('returns NOT_FOUND for unknown schedule and CONFLICT_STATE for draft', async () => {
    const deps = makeDeps([seedRecord({ id: 'sch-draft', status: 'draft' })]);
    const missing = await reopenSchedule(deps, {
      tenantId: 't-1',
      scheduleId: 'nope',
      reason: 'r',
      idempotencyKey: 'k-missing',
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('NOT_FOUND');

    const conflict = await reopenSchedule(deps, {
      tenantId: 't-1',
      scheduleId: 'sch-draft',
      reason: 'r',
      idempotencyKey: 'k-conflict',
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('CONFLICT_STATE');
  });
});
