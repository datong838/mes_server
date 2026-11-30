import { describe, expect, it } from 'vitest';
import {
  InMemoryEnergyReadingRepo,
  correctEnergyReading,
  type HandlerDeps,
} from './energy.reading.correct.handler.js';

function buildDeps(): { deps: HandlerDeps; repo: InMemoryEnergyReadingRepo } {
  const repo = new InMemoryEnergyReadingRepo();
  repo.seedReading({ readingId: 'reading-1', value: 100, unit: 'kWh', status: 'active' });
  let counter = 0;
  const deps: HandlerDeps = {
    repo,
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => `corr-${++counter}` },
  };
  return { deps, repo };
}

const validRequest = {
  readingId: 'reading-1',
  correctedValue: 120,
  unit: 'kWh',
  reason: 'meter misread',
  operatorId: 'op-1',
  idempotencyKey: 'idem-1',
};

describe('energy.reading.correct', () => {
  it('corrects an active reading on the happy path', async () => {
    const { deps } = buildDeps();
    const result = await correctEnergyReading(validRequest, deps);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.readingId).toBe('reading-1');
      expect(result.data.previousValue).toBe(100);
      expect(result.data.correctedValue).toBe(120);
      expect(result.data.idempotentReplay).toBe(false);
      expect(result.data.correctionId).toBe('corr-1');
    }
  });

  it('rejects invalid arguments', async () => {
    const { deps } = buildDeps();
    const result = await correctEnergyReading(
      { ...validRequest, correctedValue: 'not-a-number' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays the same idempotency key without double-applying', async () => {
    const { deps } = buildDeps();
    const first = await correctEnergyReading(validRequest, deps);
    const second = await correctEnergyReading(validRequest, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.correctionId).toBe(first.data.correctionId);
      expect(second.data.idempotentReplay).toBe(true);
    }
  });

  it('detects idempotency conflict with different payload', async () => {
    const { deps } = buildDeps();
    await correctEnergyReading(validRequest, deps);
    const conflict = await correctEnergyReading(
      { ...validRequest, correctedValue: 999 },
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('returns READING_NOT_FOUND for unknown reading', async () => {
    const { deps } = buildDeps();
    const result = await correctEnergyReading(
      { ...validRequest, readingId: 'missing' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('READING_NOT_FOUND');
    }
  });
});
