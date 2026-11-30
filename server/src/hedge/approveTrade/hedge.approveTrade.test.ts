import { describe, it, expect, beforeEach } from 'vitest';
import {
  approveTradeHandler,
  InMemoryHedgeRepo,
  type TradeRecord,
} from './hedge.approveTrade.handler.js';

const FIXED_NOW = () => new Date('2024-01-01T00:00:00.000Z');

function pendingTrade(tradeId: string): TradeRecord {
  return {
    tradeId,
    status: 'PENDING',
    approvedAt: null,
    approverId: null,
    decision: null,
    comment: null,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tradeId: 'T-1001',
    approverId: 'U-42',
    decision: 'APPROVE',
    comment: 'looks good',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('hedge.approveTrade', () => {
  let repo: InMemoryHedgeRepo;

  beforeEach(() => {
    repo = new InMemoryHedgeRepo();
    repo.seedTrade(pendingTrade('T-1001'));
  });

  it('正常路径：审批通过并返回 APPROVED', async () => {
    const result = await approveTradeHandler(validRequest(), repo, FIXED_NOW);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      tradeId: 'T-1001',
      status: 'APPROVED',
      approvedAt: '2024-01-01T00:00:00.000Z',
      idempotent: false,
    });
    const stored = await repo.getTrade('T-1001');
    expect(stored?.status).toBe('APPROVED');
    expect(stored?.approverId).toBe('U-42');
  });

  it('正常路径：拒绝交易返回 REJECTED', async () => {
    const result = await approveTradeHandler(
      validRequest({ decision: 'REJECT', idempotencyKey: 'idem-reject' }),
      repo,
      FIXED_NOW,
    );
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect((result.body as { status: string }).status).toBe('REJECTED');
  });

  it('参数非法：缺少 tradeId 返回 INVALID_ARGUMENT', async () => {
    const result = await approveTradeHandler(validRequest({ tradeId: '' }), repo, FIXED_NOW);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect((result.body as { code: string }).code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：decision 取值非法返回 INVALID_ARGUMENT', async () => {
    const result = await approveTradeHandler(
      validRequest({ decision: 'MAYBE' }),
      repo,
      FIXED_NOW,
    );
    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect((result.body as { code: string }).code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 与相同载荷返回幂等结果', async () => {
    const first = await approveTradeHandler(validRequest(), repo, FIXED_NOW);
    const second = await approveTradeHandler(validRequest(), repo, FIXED_NOW);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect((second.body as { idempotent: boolean }).idempotent).toBe(true);
    expect((second.body as { status: string }).status).toBe('APPROVED');
  });

  it('重复提交：相同 idempotencyKey 但载荷不同返回 IDEMPOTENCY_CONFLICT', async () => {
    await approveTradeHandler(validRequest(), repo, FIXED_NOW);
    const conflict = await approveTradeHandler(
      validRequest({ decision: 'REJECT' }),
      repo,
      FIXED_NOW,
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.status).toBe(409);
    expect((conflict.body as { code: string }).code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('交易不存在返回 TRADE_NOT_FOUND', async () => {
    const result = await approveTradeHandler(
      validRequest({ tradeId: 'T-9999' }),
      repo,
      FIXED_NOW,
    );
    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect((result.body as { code: string }).code).toBe('TRADE_NOT_FOUND');
  });
});
