import { describe, expect, it } from 'vitest';
import {
  submitMeasureResult,
  type MeasureResultRecord,
  type SubmitMeasureResultDeps,
} from './improvement.submitMeasureResult.handler.js';

interface Harness {
  deps: SubmitMeasureResultDeps;
  seedImprovement(improvementId: string, measureIds: string[]): void;
  records(): MeasureResultRecord[];
}

function createHarness(): Harness {
  const improvements = new Map<string, Set<string>>();
  const store = new Map<string, MeasureResultRecord>();
  let seq = 0;
  const fixedNow = new Date('2024-05-01T10:00:00.000Z');

  const deps: SubmitMeasureResultDeps = {
    improvementRepo: {
      async improvementExists(improvementId: string): Promise<boolean> {
        return improvements.has(improvementId);
      },
      async measureBelongsToImprovement(improvementId: string, measureId: string): Promise<boolean> {
        const set = improvements.get(improvementId);
        return set !== undefined && set.has(measureId);
      },
    },
    measureResultRepo: {
      async findByIdempotencyKey(idempotencyKey: string): Promise<MeasureResultRecord | null> {
        return store.get(idempotencyKey) ?? null;
      },
      async insert(record: MeasureResultRecord): Promise<void> {
        if (store.has(record.idempotencyKey)) {
          throw new Error('duplicate idempotencyKey');
        }
        store.set(record.idempotencyKey, record);
      },
    },
    clock: { now: () => fixedNow },
    idGenerator: {
      next: () => {
        seq += 1;
        return `rec-${seq}`;
      },
    },
  };

  return {
    deps,
    seedImprovement(improvementId: string, measureIds: string[]): void {
      improvements.set(improvementId, new Set(measureIds));
    },
    records(): MeasureResultRecord[] {
      return [...store.values()];
    },
  };
}

const validRequest = {
  improvementId: 'imp-001',
  measureId: 'mea-001',
  operatorId: 'usr-001',
  resultValue: 12.5,
  resultUnit: '%',
  remark: 'first submission',
  idempotencyKey: 'idem-key-0001',
};

describe('improvement.submitMeasureResult', () => {
  it('submits a measure result on the happy path', async () => {
    const h = createHarness();
    h.seedImprovement('imp-001', ['mea-001']);

    const result = await submitMeasureResult(h.deps, validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.recordId).toBe('rec-1');
    expect(result.data.improvementId).toBe('imp-001');
    expect(result.data.measureId).toBe('mea-001');
    expect(result.data.status).toBe('submitted');
    expect(result.data.submittedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);
    expect(h.records()).toHaveLength(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const h = createHarness();
    h.seedImprovement('imp-001', ['mea-001']);

    const badValue = await submitMeasureResult(h.deps, { ...validRequest, resultValue: 'not-a-number' });
    expect(badValue.ok).toBe(false);
    if (badValue.ok) return;
    expect(badValue.error.code).toBe('INVALID_ARGUMENT');
    expect(badValue.error.details?.field).toBe('resultValue');

    const missingKey = await submitMeasureResult(h.deps, { ...validRequest, idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (missingKey.ok) return;
    expect(missingKey.error.code).toBe('INVALID_ARGUMENT');
    expect(missingKey.error.details?.field).toBe('idempotencyKey');

    const notObject = await submitMeasureResult(h.deps, null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    expect(h.records()).toHaveLength(0);
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', async () => {
    const h = createHarness();
    h.seedImprovement('imp-001', ['mea-001']);

    const first = await submitMeasureResult(h.deps, validRequest);
    const second = await submitMeasureResult(h.deps, validRequest);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.recordId).toBe(first.data.recordId);
    expect(second.data.idempotentReplay).toBe(true);
    expect(h.records()).toHaveLength(1);
  });

  it('returns NOT_FOUND when the measure does not belong to the improvement', async () => {
    const h = createHarness();
    h.seedImprovement('imp-001', ['mea-999']);

    const result = await submitMeasureResult(h.deps, validRequest);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
    expect(h.records()).toHaveLength(0);
  });
});
