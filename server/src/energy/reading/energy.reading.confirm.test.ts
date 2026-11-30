import { describe, expect, it } from 'vitest';
import {
  confirmReading,
  createInMemoryReadingRepo,
  isHandlerError,
  type EnergyReadingRecord,
  type HandlerDeps,
} from './energy.reading.confirm.handler.js';

function makeReading(overrides: Partial<EnergyReadingRecord> = {}): EnergyReadingRecord {
  return {
    readingId: 'rd-001',
    meterId: 'meter-01',
    periodStart: '2024-01-01T00:00:00.000Z',
    periodEnd: '2024-01-02T00:00:00.000Z',
    value: 123.45,
    unit: 'kWh',
    status: 'pending',
    confirmedBy: null,
    confirmedAt: null,
    version: 1,
    ...overrides,
  };
}

function makeDeps(seed: EnergyReadingRecord[]): HandlerDeps {
  return {
    repo: createInMemoryReadingRepo(seed),
    now: () => new Date('2024-02-01T10:00:00.000Z'),
    newId: () => 'trace-fixed',
  };
}

describe('energy.reading.confirm', () => {
  it('confirms a pending reading (normal path)', async () => {
    const deps = makeDeps([makeReading()]);
    const result = await confirmReading({ readingId: 'rd-001', operatorId: 'user-9' }, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.readingId).toBe('rd-001');
    expect(result.data.status).toBe('confirmed');
    expect(result.data.confirmedBy).toBe('user-9');
    expect(result.data.confirmedAt).toBe('2024-02-01T10:00:00.000Z');
    expect(result.data.version).toBe(2);
    expect(result.data.idempotent).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([makeReading()]);

    const missingId = await confirmReading({ operatorId: 'user-9' }, deps);
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) {
      expect(missingId.error.code).toBe('INVALID_ARGUMENT');
      expect(isHandlerError(missingId.error)).toBe(true);
    }

    const missingOperator = await confirmReading({ readingId: 'rd-001' }, deps);
    expect(missingOperator.ok).toBe(false);
    if (!missingOperator.ok) {
      expect(missingOperator.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await confirmReading('bad-input', deps);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated confirmation', async () => {
    const deps = makeDeps([makeReading()]);

    const first = await confirmReading({ readingId: 'rd-001', operatorId: 'user-9' }, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotent).toBe(false);
    expect(first.data.version).toBe(2);

    const second = await confirmReading({ readingId: 'rd-001', operatorId: 'user-9' }, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotent).toBe(true);
    expect(second.data.version).toBe(2);
    expect(second.data.confirmedAt).toBe(first.data.confirmedAt);
  });

  it('returns READING_NOT_FOUND for unknown reading', async () => {
    const deps = makeDeps([]);
    const result = await confirmReading({ readingId: 'missing', operatorId: 'user-9' }, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('READING_NOT_FOUND');
    }
  });
});
