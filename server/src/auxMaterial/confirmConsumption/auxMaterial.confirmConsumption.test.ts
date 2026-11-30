import { describe, expect, it } from 'vitest';
import {
  InMemoryConsumptionRepo,
  confirmConsumptionService,
  handler,
  validateRequest,
  type ConfirmConsumptionRequest,
  type ConsumptionRecord,
} from './auxMaterial.confirmConsumption.handler.js';

function seedRecord(overrides: Partial<ConsumptionRecord> = {}): ConsumptionRecord {
  return {
    consumptionId: 'C-1',
    materialId: 'M-1',
    quantity: 5,
    unit: 'kg',
    operatorId: 'U-1',
    status: 'PENDING',
    confirmedAt: null,
    idempotencyKey: null,
    remark: null,
    ...overrides,
  };
}

function validRequest(overrides: Partial<ConfirmConsumptionRequest> = {}): ConfirmConsumptionRequest {
  return {
    consumptionId: 'C-1',
    materialId: 'M-1',
    quantity: 5,
    unit: 'kg',
    operatorId: 'U-1',
    idempotencyKey: 'IDEM-1',
    ...overrides,
  };
}

const fixedNow = () => new Date('2024-01-01T00:00:00.000Z');

describe('auxMaterial.confirmConsumption handler', () => {
  it('confirms a pending consumption (normal path)', async () => {
    const repo = new InMemoryConsumptionRepo([seedRecord()]);
    const res = await handler(validRequest(), { repo, now: fixedNow }, { traceId: 'T-1' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const data = res.body.data as Record<string, unknown>;
    expect(data.consumptionId).toBe('C-1');
    expect(data.status).toBe('CONFIRMED');
    expect(data.confirmedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(data.replayed).toBe(false);
    expect(res.body.traceId).toBe('T-1');
  });

  it('rejects invalid input with 400', async () => {
    const repo = new InMemoryConsumptionRepo([seedRecord()]);
    const res = await handler({ consumptionId: 'C-1', quantity: -1 }, { repo, now: fixedNow });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    const repo = new InMemoryConsumptionRepo([seedRecord()]);
    const first = await handler(validRequest(), { repo, now: fixedNow });
    const second = await handler(validRequest(), { repo, now: fixedNow });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstData = first.body.data as Record<string, unknown>;
    const secondData = second.body.data as Record<string, unknown>;
    expect(firstData.replayed).toBe(false);
    expect(secondData.replayed).toBe(true);
    expect(secondData.confirmedAt).toBe(firstData.confirmedAt);
  });

  it('returns 404 when record is missing', async () => {
    const repo = new InMemoryConsumptionRepo([]);
    const res = await handler(validRequest(), { repo, now: fixedNow });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('returns 409 on idempotency key mismatch', async () => {
    const repo = new InMemoryConsumptionRepo([
      seedRecord({ consumptionId: 'C-2', idempotencyKey: 'IDEM-1', status: 'CONFIRMED', confirmedAt: '2024-01-01T00:00:00.000Z' }),
      seedRecord(),
    ]);
    const res = await handler(validRequest(), { repo, now: fixedNow });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('IDEMPOTENCY_MISMATCH');
  });
});

describe('validateRequest', () => {
  it('accepts a valid payload', () => {
    const result = validateRequest(validRequest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.consumptionId).toBe('C-1');
    }
  });

  it('rejects non-object input', () => {
    const result = validateRequest(null);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects missing idempotencyKey', () => {
    const result = validateRequest({ ...validRequest(), idempotencyKey: '' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('idempotencyKey');
    }
  });
});

describe('confirmConsumptionService', () => {
  it('confirms and persists via repo', async () => {
    const repo = new InMemoryConsumptionRepo([seedRecord()]);
    const result = await confirmConsumptionService(validRequest(), { repo, now: fixedNow });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe('CONFIRMED');
      expect(result.data.replayed).toBe(false);
    }
    const stored = await repo.findById('C-1');
    expect(stored?.status).toBe('CONFIRMED');
    expect(stored?.idempotencyKey).toBe('IDEM-1');
  });

  it('rejects cancelled record', async () => {
    const repo = new InMemoryConsumptionRepo([seedRecord({ status: 'CANCELLED' })]);
    const result = await confirmConsumptionService(validRequest(), { repo, now: fixedNow });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('CONFLICT');
    }
  });

  it('replays when already confirmed with same key', async () => {
    const repo = new InMemoryConsumptionRepo([
      seedRecord({ status: 'CONFIRMED', confirmedAt: '2024-01-01T00:00:00.000Z', idempotencyKey: 'IDEM-1' }),
    ]);
    const result = await confirmConsumptionService(validRequest(), { repo, now: fixedNow });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.replayed).toBe(true);
      expect(result.data.confirmedAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });
});
