import { describe, expect, it } from 'vitest';
import {
  handlePayrollAdjust,
  InMemoryPayrollAdjustRepo,
  validatePayrollAdjustRequest,
  type PayrollAdjustDeps,
  type PayrollAdjustRequest,
} from './payroll.adjust.handler.js';

function makeDeps(): PayrollAdjustDeps {
  let seq = 0;
  return {
    repo: new InMemoryPayrollAdjustRepo(),
    now: () => new Date('2024-06-01T00:00:00.000Z'),
    newId: () => `adj-${++seq}`,
  };
}

function validRequest(overrides: Partial<PayrollAdjustRequest> = {}): PayrollAdjustRequest {
  return {
    tenantId: 'tenant-1',
    period: '2024-06',
    employeeId: 'emp-1',
    itemCode: 'BONUS',
    action: 'increase',
    amount: 500,
    reason: 'performance bonus',
    requestId: 'req-1',
    ...overrides,
  };
}

describe('payroll.adjust handler', () => {
  it('creates an adjustment on the happy path', async () => {
    const deps = makeDeps();
    const result = await handlePayrollAdjust(validRequest(), deps);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.idempotent).toBe(false);
      expect(result.data.id).toBe('adj-1');
      expect(result.data.amount).toBe(500);
      expect(result.data.requestId).toBe('req-1');
      expect(result.data.createdAt).toBe('2024-06-01T00:00:00.000Z');
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const badPeriod = await handlePayrollAdjust(validRequest({ period: '2024-13' }), deps);
    expect(badPeriod.ok).toBe(false);
    if (!badPeriod.ok) {
      expect(badPeriod.code).toBe('INVALID_ARGUMENT');
    }

    const badAction = await handlePayrollAdjust(
      validRequest({ action: 'multiply' as unknown as PayrollAdjustRequest['action'] }),
      deps,
    );
    expect(badAction.ok).toBe(false);

    const badAmount = await handlePayrollAdjust(validRequest({ amount: Number.NaN }), deps);
    expect(badAmount.ok).toBe(false);

    const negativeIncrease = await handlePayrollAdjust(validRequest({ amount: -10 }), deps);
    expect(negativeIncrease.ok).toBe(false);

    const missingReason = await handlePayrollAdjust(
      validRequest({ reason: '' }),
      deps,
    );
    expect(missingReason.ok).toBe(false);

    const notObject = await handlePayrollAdjust('nope', deps);
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent for duplicate requestId submissions', async () => {
    const deps = makeDeps();
    const first = await handlePayrollAdjust(validRequest(), deps);
    const second = await handlePayrollAdjust(validRequest({ amount: 999 }), deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.idempotent).toBe(false);
      expect(second.idempotent).toBe(true);
      expect(second.data.id).toBe(first.data.id);
      expect(second.data.amount).toBe(500);
    }
  });

  it('validatePayrollAdjustRequest accepts set action with zero amount', () => {
    const res = validatePayrollAdjustRequest(validRequest({ action: 'set', amount: 0 }));
    expect(res.ok).toBe(true);
  });
});
