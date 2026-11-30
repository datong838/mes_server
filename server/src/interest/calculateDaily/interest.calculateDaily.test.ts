import { describe, expect, it } from 'vitest';
import {
  InMemoryDailyInterestRepo,
  computeDailyInterest,
  createCalculateDailyHandler,
  validateRequest,
  type CalculateDailyRequest,
} from './interest.calculateDaily.handler.js';

function makeHandler() {
  const repo = new InMemoryDailyInterestRepo();
  const handler = createCalculateDailyHandler({
    repo,
    now: () => new Date('2024-01-15T00:00:00.000Z'),
  });
  return { repo, handler };
}

const validReq: CalculateDailyRequest = {
  accountId: 'ACC-001',
  bizDate: '2024-01-15',
  principalCents: 1_000_000,
  annualRateBps: 365,
  idempotencyKey: 'idem-001',
};

describe('interest.calculateDaily handler', () => {
  it('正常路径: 计算单日利息并落库', () => {
    const { handler, repo } = makeHandler();
    const res = handler(validReq);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // 365bps = 3.65% 年化 -> 日利率 0.0001
    expect(res.data.dailyRate).toBeCloseTo(0.0001, 12);
    expect(res.data.days).toBe(1);
    // 1_000_000 分 * 0.0001 = 100 分
    expect(res.data.interestCents).toBe(100);
    expect(res.data.replayed).toBe(false);
    expect(res.data.accountId).toBe('ACC-001');
    expect(res.data.bizDate).toBe('2024-01-15');

    const stored = repo.findByIdempotencyKey('idem-001');
    expect(stored).toBeDefined();
    expect(stored?.interestCents).toBe(100);
    expect(stored?.createdAt).toBe('2024-01-15T00:00:00.000Z');
  });

  it('参数非法: 缺失/类型错误/日期非法均返回 INVALID_ARGUMENT', () => {
    const { handler } = makeHandler();

    const cases: unknown[] = [
      null,
      {},
      { ...validReq, accountId: '' },
      { ...validReq, bizDate: '2024-13-01' },
      { ...validReq, bizDate: '2024-02-30' },
      { ...validReq, principalCents: -1 },
      { ...validReq, principalCents: 1.5 },
      { ...validReq, annualRateBps: '365' },
      { ...validReq, idempotencyKey: '   ' },
    ];

    for (const c of cases) {
      const res = handler(c);
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.error.code).toBe('INVALID_ARGUMENT');
    }

    // validateRequest 直接校验
    const v = validateRequest({ ...validReq, bizDate: '2024-1-1' });
    expect(v.ok).toBe(false);
  });

  it('重复提交: 相同幂等键返回缓存结果且 replayed=true', () => {
    const { handler, repo } = makeHandler();
    const first = handler(validReq);
    expect(first.ok).toBe(true);

    const second = handler({ ...validReq });
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.data.replayed).toBe(true);
    expect(second.data.interestCents).toBe(first.data.interestCents);
    expect(second.data.dailyRate).toBe(first.data.dailyRate);

    // 仅一条记录
    expect(repo.findByIdempotencyKey('idem-001')).toBeDefined();
  });

  it('重复提交: 相同幂等键但载荷不同返回 DUPLICATE_CONFLICT', () => {
    const { handler } = makeHandler();
    const first = handler(validReq);
    expect(first.ok).toBe(true);

    const conflict = handler({ ...validReq, principalCents: 2_000_000 });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('DUPLICATE_CONFLICT');
  });

  it('computeDailyInterest: 零本金/零利率边界', () => {
    expect(computeDailyInterest(0, 365)).toEqual({
      dailyRate: 0.0001,
      days: 1,
      interestCents: 0,
    });
    expect(computeDailyInterest(1_000_000, 0)).toEqual({
      dailyRate: 0,
      days: 1,
      interestCents: 0,
    });
  });
});
