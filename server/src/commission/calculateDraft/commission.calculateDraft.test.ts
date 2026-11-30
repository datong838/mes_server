import { describe, expect, it } from 'vitest';
import {
  InMemoryDraftRepo,
  buildDraft,
  computeCommission,
  handleCalculateDraft,
  validateRequest,
  type CalculateDraftRequest,
} from './commission.calculateDraft.handler.js';

function makeRequest(overrides: Partial<CalculateDraftRequest> = {}): CalculateDraftRequest {
  return {
    requestId: 'req-001',
    tenantId: 'tenant-a',
    period: '2024-06',
    currency: 'CNY',
    lines: [
      {
        lineId: 'l1',
        salespersonId: 'sp-1',
        amount: 1000,
        quantity: 2,
        rule: { ruleId: 'r-percent', type: 'PERCENT', rate: 0.05 },
      },
      {
        lineId: 'l2',
        salespersonId: 'sp-2',
        amount: 500,
        quantity: 3,
        rule: { ruleId: 'r-fixed', type: 'FIXED', amount: 10 },
      },
      {
        lineId: 'l3',
        salespersonId: 'sp-3',
        amount: 8000,
        quantity: 1,
        rule: {
          ruleId: 'r-tiered',
          type: 'TIERED',
          tiers: [
            { minAmount: 0, rate: 0.01 },
            { minAmount: 5000, rate: 0.03 },
          ],
        },
      },
    ],
    ...overrides,
  };
}

describe('commission.calculateDraft', () => {
  it('正常路径：计算各规则佣金并汇总', async () => {
    const repo = new InMemoryDraftRepo();
    const result = await handleCalculateDraft(makeRequest(), repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const draft = result.value;
    expect(draft.idempotentReplay).toBe(false);
    expect(draft.lines).toHaveLength(3);
    expect(draft.lines[0]?.commissionAmount).toBe(50);
    expect(draft.lines[1]?.commissionAmount).toBe(30);
    expect(draft.lines[2]?.commissionAmount).toBe(240);
    expect(draft.totalCommission).toBe(320);
    expect(draft.currency).toBe('CNY');
  });

  it('参数非法：period/currency/lines 校验失败返回错误码', async () => {
    const repo = new InMemoryDraftRepo();
    const badPeriod = await handleCalculateDraft(
      makeRequest({ period: '2024-13' }),
      repo,
    );
    expect(badPeriod.ok).toBe(false);
    if (!badPeriod.ok) {
      expect(badPeriod.error.code).toBe('INVALID_ARGUMENT');
    }

    const badCurrency = await handleCalculateDraft(
      makeRequest({ currency: 'cny' }),
      repo,
    );
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) {
      expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');
    }

    const emptyLines = await handleCalculateDraft(makeRequest({ lines: [] }), repo);
    expect(emptyLines.ok).toBe(false);
    if (!emptyLines.ok) {
      expect(emptyLines.error.code).toBe('VALIDATION_FAILED');
    }

    const badRule = validateRequest({
      ...makeRequest(),
      lines: [
        {
          lineId: 'l1',
          salespersonId: 'sp-1',
          amount: 100,
          quantity: 1,
          rule: { ruleId: 'r', type: 'PERCENT', rate: 2 },
        },
      ],
    });
    expect(badRule.ok).toBe(false);
    if (!badRule.ok) {
      expect(badRule.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('重复提交：相同 requestId 幂等返回同一草稿', async () => {
    const repo = new InMemoryDraftRepo();
    const req = makeRequest({ requestId: 'req-idem' });
    const first = await handleCalculateDraft(req, repo);
    const second = await handleCalculateDraft(req, repo);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.draftId).toBe(first.value.draftId);
    expect(second.value.totalCommission).toBe(first.value.totalCommission);
  });

  it('computeCommission 与 buildDraft 边界：零金额与阶梯边界', () => {
    expect(computeCommission(0, 5, { ruleId: 'r', type: 'PERCENT', rate: 0.1 })).toBe(0);
    expect(
      computeCommission(5000, 1, {
        ruleId: 'r',
        type: 'TIERED',
        tiers: [
          { minAmount: 0, rate: 0.01 },
          { minAmount: 5000, rate: 0.03 },
        ],
      }),
    ).toBe(150);
    const draft = buildDraft(makeRequest({ requestId: 'req-build' }));
    expect(draft.requestId).toBe('req-build');
    expect(draft.lines.every((l) => l.appliedRuleId.length > 0)).toBe(true);
  });
});
