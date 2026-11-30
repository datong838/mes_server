import { describe, it, expect, beforeEach } from 'vitest';
import {
  handleFreezeInputs,
  type Deps,
  type ScheduleRecord,
  type IdempotencyRecord,
  type FreezeInputsResponse,
} from './schedule.freezeInputs.handler.js';

class InMemoryScheduleRepo {
  private store = new Map<string, ScheduleRecord>();

  seed(record: ScheduleRecord): void {
    this.store.set(record.scheduleId, { ...record });
  }

  async findById(scheduleId: string): Promise<ScheduleRecord | null> {
    const found = this.store.get(scheduleId);
    return found ? { ...found } : null;
  }

  async markFrozen(scheduleId: string, frozenAt: string, freezeReason: string | null): Promise<void> {
    const found = this.store.get(scheduleId);
    if (!found) {
      throw new Error('schedule not found during markFrozen');
    }
    this.store.set(scheduleId, { ...found, frozen: true, frozenAt, freezeReason });
  }
}

class InMemoryIdempotencyRepo {
  private store = new Map<string, IdempotencyRecord>();

  async get(key: string): Promise<IdempotencyRecord | null> {
    const found = this.store.get(key);
    return found ? { ...found, response: { ...found.response } } : null;
  }

  async put(record: IdempotencyRecord): Promise<void> {
    this.store.set(record.key, { ...record, response: { ...record.response } });
  }
}

const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');

function buildDeps(): { deps: Deps; scheduleRepo: InMemoryScheduleRepo } {
  const scheduleRepo = new InMemoryScheduleRepo();
  const idempotencyRepo = new InMemoryIdempotencyRepo();
  const deps: Deps = {
    scheduleRepo,
    idempotencyRepo,
    now: () => FIXED_NOW,
  };
  return { deps, scheduleRepo };
}

const validRequest = {
  scheduleId: 'sched-001',
  freezeReason: 'baseline lock',
  idempotencyKey: 'idem-key-001',
  actorId: 'user-42',
};

describe('schedule.freezeInputs handler', () => {
  let deps: Deps;
  let scheduleRepo: InMemoryScheduleRepo;

  beforeEach(() => {
    const built = buildDeps();
    deps = built.deps;
    scheduleRepo = built.scheduleRepo;
    scheduleRepo.seed({
      scheduleId: 'sched-001',
      frozen: false,
      frozenAt: null,
      freezeReason: null,
    });
  });

  it('freezes inputs on the happy path', async () => {
    const result = await handleFreezeInputs(deps, validRequest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.scheduleId).toBe('sched-001');
    expect(result.value.frozen).toBe(true);
    expect(result.value.frozenAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.freezeReason).toBe('baseline lock');
    expect(result.value.idempotencyKey).toBe('idem-key-001');

    const persisted = await scheduleRepo.findById('sched-001');
    expect(persisted?.frozen).toBe(true);
    expect(persisted?.frozenAt).toBe(FIXED_NOW.toISOString());
  });

  it('rejects invalid arguments', async () => {
    const badSchedule = await handleFreezeInputs(deps, { ...validRequest, scheduleId: '' });
    expect(badSchedule.ok).toBe(false);
    if (!badSchedule.ok) expect(badSchedule.code).toBe('INVALID_ARGUMENT');

    const badKey = await handleFreezeInputs(deps, { ...validRequest, idempotencyKey: 'bad key!' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.code).toBe('INVALID_ARGUMENT');

    const badActor = await handleFreezeInputs(deps, { ...validRequest, actorId: 123 });
    expect(badActor.ok).toBe(false);
    if (!badActor.ok) expect(badActor.code).toBe('INVALID_ARGUMENT');

    const badReason = await handleFreezeInputs(deps, { ...validRequest, freezeReason: 'x'.repeat(513) });
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) expect(badReason.code).toBe('INVALID_ARGUMENT');

    const notObject = await handleFreezeInputs(deps, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const first = await handleFreezeInputs(deps, validRequest);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handleFreezeInputs(deps, validRequest);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value).toEqual(first.value);

    const conflict = await handleFreezeInputs(deps, {
      ...validRequest,
      freezeReason: 'different reason',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns SCHEDULE_NOT_FOUND for unknown schedule', async () => {
    const result = await handleFreezeInputs(deps, { ...validRequest, scheduleId: 'sched-missing' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('SCHEDULE_NOT_FOUND');
  });

  it('returns ALREADY_FROZEN when schedule is already frozen', async () => {
    scheduleRepo.seed({
      scheduleId: 'sched-002',
      frozen: true,
      frozenAt: '2024-01-01T00:00:00.000Z',
      freezeReason: 'earlier',
    });
    const result = await handleFreezeInputs(deps, {
      ...validRequest,
      scheduleId: 'sched-002',
      idempotencyKey: 'idem-key-002',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ALREADY_FROZEN');
  });

  it('wraps unexpected repo errors as INTERNAL_ERROR', async () => {
    const failingDeps: Deps = {
      ...deps,
      scheduleRepo: {
        findById: async (): Promise<ScheduleRecord | null> => {
          throw new Error('db down');
        },
        markFrozen: async (): Promise<void> => {
          throw new Error('db down');
        },
      },
    };
    const result = await handleFreezeInputs(failingDeps, validRequest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('INTERNAL_ERROR');
      expect(result.message).toBe('db down');
    }
  });

  it('produces a response shape matching the contract', async () => {
    const result = await handleFreezeInputs(deps, validRequest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const value: FreezeInputsResponse = result.value;
    expect(Object.keys(value).sort()).toEqual(
      ['freezeReason', 'frozen', 'frozenAt', 'idempotencyKey', 'scheduleId'].sort(),
    );
  });
});
