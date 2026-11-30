import { describe, expect, it } from 'vitest';
import {
  InMemoryValuationRecordRepo,
  ValuationRecordService,
  handleEnergyValuationRecord,
  handleEnergyValuationRecordGet,
  validateValuationRecordInput,
  type HandlerContext,
  type ValuationRecordInput,
} from './energy.valuation.record.handler.js';

function makeContext(): HandlerContext {
  let seq = 0;
  const repo = new InMemoryValuationRecordRepo();
  const service = new ValuationRecordService({
    repo,
    now: () => new Date('2024-06-01T00:00:00.000Z'),
    newId: () => `rec-${++seq}`,
  });
  return { service };
}

function validBody(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    siteId: 'site-1',
    period: '2024-06',
    energyType: 'electricity',
    quantity: 120.5,
    unit: 'kWh',
    unitPrice: 0.42,
    currency: 'CNY',
    valuationDate: '2024-06-30',
    remark: 'monthly valuation',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('energy.valuation.record handler', () => {
  it('records a valuation successfully (happy path)', async () => {
    const ctx = makeContext();
    const result = await handleEnergyValuationRecord(ctx, validBody());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.id).toBe('rec-1');
    expect(result.data.tenantId).toBe('tenant-1');
    expect(result.data.amount).toBeCloseTo(50.61, 2);
    expect(result.data.status).toBe('submitted');
    expect(result.data.remark).toBe('monthly valuation');
    expect(result.data.createdAt).toBe('2024-06-01T00:00:00.000Z');
  });

  it('rejects invalid parameters with error codes', async () => {
    const ctx = makeContext();

    const missing = await handleEnergyValuationRecord(ctx, { tenantId: 'tenant-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('MISSING_FIELD');
    }

    const badPeriod = await handleEnergyValuationRecord(ctx, validBody({ period: '2024-13' }));
    expect(badPeriod.ok).toBe(false);
    if (!badPeriod.ok) {
      expect(badPeriod.error.code).toBe('INVALID_PERIOD');
      expect(badPeriod.error.field).toBe('period');
    }

    const badQuantity = await handleEnergyValuationRecord(ctx, validBody({ quantity: -5 }));
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) {
      expect(badQuantity.error.code).toBe('INVALID_NUMBER');
      expect(badQuantity.error.field).toBe('quantity');
    }

    const badDate = await handleEnergyValuationRecord(ctx, validBody({ valuationDate: '2024/06/30' }));
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.code).toBe('INVALID_DATE');
    }

    const notObject = await handleEnergyValuationRecord(ctx, null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const ctx = makeContext();
    const first = await handleEnergyValuationRecord(ctx, validBody());
    const second = await handleEnergyValuationRecord(ctx, validBody({ quantity: 999 }));
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.data.id).toBe(first.data.id);
    expect(second.data.quantity).toBe(first.data.quantity);
    expect(second.data.amount).toBe(first.data.amount);
  });

  it('validates input directly and supports get by id', async () => {
    const parsed = validateValuationRecordInput(validBody());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const input: ValuationRecordInput = parsed.data;
      expect(input.currency).toBe('CNY');
    }

    const ctx = makeContext();
    const created = await handleEnergyValuationRecord(ctx, validBody());
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const fetched = await handleEnergyValuationRecordGet(ctx, 'tenant-1', created.data.id);
    expect(fetched.ok).toBe(true);
    if (fetched.ok) {
      expect(fetched.data.id).toBe(created.data.id);
    }

    const missing = await handleEnergyValuationRecordGet(ctx, 'tenant-1', 'nope');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
    }
  });
});
