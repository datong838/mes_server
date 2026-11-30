import { describe, expect, it } from 'vitest';

import {
  createInMemoryPayrollReconcilePaymentRepo,
  reconcilePayment,
} from './payroll.reconcilePayment.handler.js';
import type {
  PayrollReconcilePaymentDeps,
  PayrollReconcilePaymentRequest,
  PayrollReconcilePaymentResponse,
} from './payroll.reconcilePayment.handler.js';

function makeDeps(fixedNow?: Date): PayrollReconcilePaymentDeps {
  const now = fixedNow ?? new Date('2024-06-01T00:00:00.000Z');
  return {
    repo: createInMemoryPayrollReconcilePaymentRepo(),
    now: () => now,
  };
}

function makeRequest(overrides?: Partial<PayrollReconcilePaymentRequest>): PayrollReconcilePaymentRequest {
  return {
    tenantId: 'tenant-1',
    period: '2024-05',
    paymentBatchId: 'batch-1',
    idempotencyKey: 'idem-1',
    entries: [
      { employeeId: 'e1', payrollAmountCents: 100000, ledgerAmountCents: 100000 },
      { employeeId: 'e2', payrollAmountCents: 200000, ledgerAmountCents: 190000 },
      { employeeId: 'e3', payrollAmountCents: 0, ledgerAmountCents: 50000 },
      { employeeId: 'e4', payrollAmountCents: 70000, ledgerAmountCents: 0 },
    ],
    ...overrides,
  };
}

describe('payroll.reconcilePayment', () => {
  it('正常路径：对账分类与汇总正确', async () => {
    const deps = makeDeps();
    const result = await reconcilePayment(makeRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected ok result');
    }
    const data: PayrollReconcilePaymentResponse = result.data;
    expect(data.tenantId).toBe('tenant-1');
    expect(data.period).toBe('2024-05');
    expect(data.paymentBatchId).toBe('batch-1');
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.reconciledAt).toBe('2024-06-01T00:00:00.000Z');
    expect(data.totalEntries).toBe(4);
    expect(data.matchedCount).toBe(1);
    expect(data.mismatchedCount).toBe(1);
    expect(data.missingCount).toBe(2);

    const byEmployee = new Map(data.results.map((r) => [r.employeeId, r]));
    expect(byEmployee.get('e1')?.status).toBe('matched');
    expect(byEmployee.get('e1')?.differenceCents).toBe(0);
    expect(byEmployee.get('e2')?.status).toBe('mismatched');
    expect(byEmployee.get('e2')?.differenceCents).toBe(10000);
    expect(byEmployee.get('e3')?.status).toBe('missing_in_payroll');
    expect(byEmployee.get('e4')?.status).toBe('missing_in_ledger');
  });

  it('参数非法：缺字段 / 空 entries / 重复员工 / 非整数金额', async () => {
    const deps = makeDeps();

    const missing = await reconcilePayment({ tenantId: 'tenant-1' }, deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      throw new Error('expected failure');
    }
    expect(missing.error.code).toBe('INVALID_INPUT');

    const empty = await reconcilePayment(makeRequest({ entries: [] }), deps);
    expect(empty.ok).toBe(false);
    if (empty.ok) {
      throw new Error('expected failure');
    }
    expect(empty.error.code).toBe('EMPTY_ENTRIES');

    const duplicate = await reconcilePayment(
      makeRequest({
        entries: [
          { employeeId: 'e1', payrollAmountCents: 1, ledgerAmountCents: 1 },
          { employeeId: 'e1', payrollAmountCents: 2, ledgerAmountCents: 2 },
        ],
      }),
      deps,
    );
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) {
      throw new Error('expected failure');
    }
    expect(duplicate.error.code).toBe('DUPLICATE_EMPLOYEE');

    const badAmount = await reconcilePayment(
      makeRequest({
        entries: [{ employeeId: 'e1', payrollAmountCents: 1.5, ledgerAmountCents: 1 }],
      }),
      deps,
    );
    expect(badAmount.ok).toBe(false);
    if (badAmount.ok) {
      throw new Error('expected failure');
    }
    expect(badAmount.error.code).toBe('INVALID_INPUT');

    const notObject = await reconcilePayment('nope', deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) {
      throw new Error('expected failure');
    }
    expect(notObject.error.code).toBe('INVALID_INPUT');
  });

  it('重复提交：相同 idempotencyKey 返回首次结果且不重复计算', async () => {
    const deps = makeDeps(new Date('2024-06-02T00:00:00.000Z'));
    const first = await reconcilePayment(makeRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected ok result');
    }

    const second = await reconcilePayment(
      makeRequest({
        entries: [{ employeeId: 'e9', payrollAmountCents: 1, ledgerAmountCents: 2 }],
      }),
      deps,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected ok result');
    }

    expect(second.data).toEqual(first.data);
    expect(second.data.totalEntries).toBe(4);
    expect(second.data.reconciledAt).toBe('2024-06-02T00:00:00.000Z');
  });
});
