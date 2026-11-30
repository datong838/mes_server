import { describe, it, expect, beforeEach } from 'vitest';
import {
  createCalculateDraftHandler,
  type CalculateDraftResult,
  type PayrollDraftRepo,
} from './payroll.calculateDraft.handler.js';

class InMemoryRepo implements PayrollDraftRepo {
  private readonly store = new Map<string, CalculateDraftResult>();
  public saveCount = 0;

  async findDraftByRequestId(requestId: string): Promise<CalculateDraftResult | null> {
    return this.store.get(requestId) ?? null;
  }

  async saveDraft(requestId: string, result: CalculateDraftResult): Promise<void> {
    this.saveCount += 1;
    this.store.set(requestId, result);
  }
}

function makeDeps(repo: PayrollDraftRepo) {
  let seq = 0;
  return {
    repo,
    newId: () => `id-${(seq += 1)}`,
    now: () => new Date('2024-06-01T00:00:00.000Z'),
  };
}

describe('payroll.calculateDraft handler', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
  });

  it('computes draft lines on the happy path', async () => {
    const handler = createCalculateDraftHandler(makeDeps(repo));
    const res = await handler({
      period: '2024-06',
      currency: 'CNY',
      requestId: 'req-1',
      items: [
        { employeeId: 'e1', baseSalary: 10000, allowance: 500, deduction: 300, overtimeHours: 2, overtimeRate: 100 },
        { employeeId: 'e2', baseSalary: 8000 },
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.period).toBe('2024-06');
    expect(res.data.currency).toBe('CNY');
    expect(res.data.lines).toHaveLength(2);
    expect(res.data.lines[0]).toEqual({ employeeId: 'e1', gross: 10700, deduction: 300, net: 10400 });
    expect(res.data.lines[1]).toEqual({ employeeId: 'e2', gross: 8000, deduction: 0, net: 8000 });
    expect(res.data.totalGross).toBe(18700);
    expect(res.data.totalNet).toBe(18400);
    expect(res.data.createdAt).toBe('2024-06-01T00:00:00.000Z');
    expect(repo.saveCount).toBe(1);
  });

  it('rejects invalid arguments', async () => {
    const handler = createCalculateDraftHandler(makeDeps(repo));

    const badPeriod = await handler({ period: '2024/06', items: [{ employeeId: 'e1', baseSalary: 1 }] });
    expect(badPeriod.ok).toBe(false);
    if (badPeriod.ok) return;
    expect(badPeriod.error.code).toBe('INVALID_ARGUMENT');

    const badItem = await handler({ period: '2024-06', items: [{ employeeId: '', baseSalary: 1 }] });
    expect(badItem.ok).toBe(false);
    if (badItem.ok) return;
    expect(badItem.error.code).toBe('INVALID_ARGUMENT');

    const negative = await handler({ period: '2024-06', items: [{ employeeId: 'e1', baseSalary: -5 }] });
    expect(negative.ok).toBe(false);
    if (negative.ok) return;
    expect(negative.error.code).toBe('INVALID_ARGUMENT');

    const empty = await handler({ period: '2024-06', items: [] });
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.error.code).toBe('EMPTY_ITEMS');

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    expect(repo.saveCount).toBe(0);
  });

  it('is idempotent for duplicate requestId submissions', async () => {
    const handler = createCalculateDraftHandler(makeDeps(repo));
    const payload = {
      period: '2024-06',
      requestId: 'dup-1',
      items: [{ employeeId: 'e1', baseSalary: 5000 }],
    };

    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.draftId).toBe(first.data.draftId);
    expect(second.data.totalNet).toBe(first.data.totalNet);
    expect(repo.saveCount).toBe(1);
  });
});
