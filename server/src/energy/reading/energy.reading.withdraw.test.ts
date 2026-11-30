import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  newReadingId,
  withdrawEnergyReading,
  type Clock,
  type InMemoryStore,
} from './energy.reading.withdraw.handler.js';

const fixedClock: Clock = { now: () => new Date('2024-01-01T00:00:00.000Z') };

function seedStore(readingId: string): InMemoryStore {
  return {
    readings: new Map([[readingId, { readingId, status: 'active', withdrawnAt: null }]]),
    withdraws: new Map(),
  };
}

function validInput(readingId: string, key = 'idem-key-0001') {
  return {
    readingId,
    operatorId: 'op_001',
    reason: 'meter replaced',
    idempotencyKey: key,
  };
}

describe('energy.reading.withdraw', () => {
  it('withdraws an active reading (happy path)', async () => {
    const readingId = newReadingId();
    const store = seedStore(readingId);
    const deps = createInMemoryDeps(store, fixedClock);

    const res = await withdrawEnergyReading(validInput(readingId), deps);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.readingId).toBe(readingId);
      expect(res.value.status).toBe('withdrawn');
      expect(res.value.withdrawnAt).toBe('2024-01-01T00:00:00.000Z');
      expect(res.value.idempotencyKey).toBe('idem-key-0001');
    }
    expect(store.readings.get(readingId)?.status).toBe('withdrawn');
    expect(store.withdraws.size).toBe(1);
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const readingId = newReadingId();
    const deps = createInMemoryDeps(seedStore(readingId), fixedClock);

    const badReading = await withdrawEnergyReading({ ...validInput(readingId), readingId: '' }, deps);
    expect(badReading.ok).toBe(false);
    if (!badReading.ok) {
      expect(badReading.error.code).toBe('INVALID_ARGUMENT');
    }

    const badKey = await withdrawEnergyReading({ ...validInput(readingId), idempotencyKey: 'short' }, deps);
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await withdrawEnergyReading(null, deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission with same key', async () => {
    const readingId = newReadingId();
    const store = seedStore(readingId);
    const deps = createInMemoryDeps(store, fixedClock);

    const first = await withdrawEnergyReading(validInput(readingId), deps);
    const second = await withdrawEnergyReading(validInput(readingId), deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
    }
    expect(store.withdraws.size).toBe(1);
  });

  it('returns READING_NOT_FOUND for unknown reading', async () => {
    const deps = createInMemoryDeps(seedStore(newReadingId()), fixedClock);
    const res = await withdrawEnergyReading(validInput(newReadingId()), deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('READING_NOT_FOUND');
    }
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused for another reading', async () => {
    const readingA = newReadingId();
    const readingB = newReadingId();
    const store = seedStore(readingA);
    store.readings.set(readingB, { readingId: readingB, status: 'active', withdrawnAt: null });
    const deps = createInMemoryDeps(store, fixedClock);

    const first = await withdrawEnergyReading(validInput(readingA, 'shared-key-01'), deps);
    expect(first.ok).toBe(true);

    const second = await withdrawEnergyReading(validInput(readingB, 'shared-key-01'), deps);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
