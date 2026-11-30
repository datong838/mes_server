import { describe, expect, it } from 'vitest';
import {
  InMemoryMetricComparisonRepo,
  RecordMetricComparisonService,
  createRecordMetricComparisonHandler,
  type RecordMetricComparisonInput,
} from './improvement.recordMetricComparison.handler.js';

function baseInput(overrides: Partial<RecordMetricComparisonInput> = {}): RecordMetricComparisonInput {
  return {
    tenantId: 'tenant-1',
    improvementId: 'imp-1',
    metricKey: 'cycle_time',
    baselineValue: 100,
    currentValue: 80,
    unit: 'seconds',
    recordedAt: '2024-05-01T10:00:00.000Z',
    idempotencyKey: 'idem-1',
    actorId: 'user-1',
    ...overrides,
  };
}

describe('improvement.recordMetricComparison', () => {
  it('records a metric comparison on the happy path', async () => {
    const handler = createRecordMetricComparisonHandler();
    const result = await handler(baseInput());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.idempotentReplay).toBe(false);
    expect(result.record.metricKey).toBe('cycle_time');
    expect(result.record.delta).toBe(-20);
    expect(result.record.deltaRatio).toBeCloseTo(-0.2);
    expect(result.record.direction).toBe('down');
    expect(result.record.unit).toBe('seconds');
    expect(result.record.recordedAt).toBe('2024-05-01T10:00:00.000Z');
  });

  it('rejects invalid input with a typed error code', async () => {
    const handler = createRecordMetricComparisonHandler();

    const missing = await handler({ ...baseInput(), tenantId: '' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('MISSING_FIELD');
    }

    const badNumber = await handler({ ...baseInput(), currentValue: Number.NaN });
    expect(badNumber.ok).toBe(false);
    if (!badNumber.ok) {
      expect(badNumber.code).toBe('INVALID_NUMBER');
    }

    const badTimestamp = await handler({ ...baseInput(), recordedAt: 'not-a-date' });
    expect(badTimestamp.ok).toBe(false);
    if (!badTimestamp.ok) {
      expect(badTimestamp.code).toBe('INVALID_TIMESTAMP');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for duplicate submissions with the same idempotency key', async () => {
    const repo = new InMemoryMetricComparisonRepo();
    const service = new RecordMetricComparisonService(repo);

    const first = await service.execute(baseInput());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.idempotentReplay).toBe(false);

    const second = await service.execute(baseInput({ currentValue: 999 }));
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.idempotentReplay).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.currentValue).toBe(80);
  });
});
