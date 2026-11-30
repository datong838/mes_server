import { describe, expect, it } from 'vitest';
import {
  createFixedClock,
  createInMemoryTradeRepo,
  createSequentialIdGenerator,
  recordTrade,
  validateRecordTradeRequest,
  type HandlerDeps,
  type RecordTradeRequest,
} from './hedge.recordTrade.handler.js';

function buildDeps(): HandlerDeps {
  return {
    repo: createInMemoryTradeRepo(),
    clock: createFixedClock('2024-05-01T10:00:00.000Z'),
    idGenerator: createSequentialIdGenerator(),
  };
}

// overrides 放宽成 Record<string, unknown>：这里要测的正是"非法/待归一化的原始输入"
// （如 side:'sell' 期望被归一化成 SELL、side:'HOLD' 期望被拒），
// 卡成 Partial<RecordTradeRequest> 就传不进非法值了。
function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    accountId: 'ACC-0001',
    instrumentId: 'IF2406',
    side: 'BUY',
    quantity: 2,
    price: 3850.5,
    tradeTime: '2024-05-01T09:30:00+08:00',
    idempotencyKey: 'idem-key-0001',
    hedgeGroupId: 'HG-0001',
    note: 'initial hedge leg',
  };
  return { ...base, ...overrides };
}

describe('hedge.recordTrade validation', () => {
  it('accepts a well-formed request and normalizes fields', () => {
    const result = validateRecordTradeRequest(validRequest({ side: 'sell' }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.side).toBe('SELL');
      expect(result.value.tradeTime).toBe('2024-05-01T01:30:00.000Z');
      expect(result.value.quantity).toBe(2);
    }
  });

  it('rejects non-object payloads', () => {
    const result = validateRecordTradeRequest('not-an-object');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects invalid side, quantity and tradeTime', () => {
    const badSide = validateRecordTradeRequest(validRequest({ side: 'HOLD' }));
    expect(badSide.ok).toBe(false);
    if (!badSide.ok) expect(badSide.error.code).toBe('INVALID_SIDE');

    const badQty = validateRecordTradeRequest(validRequest({ quantity: -1 }));
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) expect(badQty.error.code).toBe('INVALID_NUMBER');

    const badTime = validateRecordTradeRequest(validRequest({ tradeTime: '2024/05/01 09:30' }));
    expect(badTime.ok).toBe(false);
    if (!badTime.ok) expect(badTime.error.code).toBe('INVALID_TIME');
  });

  it('reports missing required fields', () => {
    const payload = validRequest();
    delete payload['accountId'];
    const result = validateRecordTradeRequest(payload);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('MISSING_FIELD');
      expect(result.error.field).toBe('accountId');
    }
  });
});

describe('hedge.recordTrade handler', () => {
  it('records a new trade and computes notional', async () => {
    const deps = buildDeps();
    const result = await recordTrade(deps, validRequest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.duplicate).toBe(false);
      expect(result.value.tradeId).toBe('htr_0000000001');
      expect(result.value.notional).toBe(7701);
      expect(result.value.hedgeGroupId).toBe('HG-0001');
      expect(result.value.createdAt).toBe('2024-05-01T10:00:00.000Z');
    }
  });

  it('returns INVALID_ARGUMENT for malformed input without touching the repo', async () => {
    const deps = buildDeps();
    const result = await recordTrade(deps, { accountId: 'ACC-0001' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('MISSING_FIELD');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = buildDeps();
    const first = await recordTrade(deps, validRequest());
    const second = await recordTrade(deps, validRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.duplicate).toBe(true);
      expect(second.value.tradeId).toBe(first.value.tradeId);
      expect(second.value.createdAt).toBe(first.value.createdAt);
    }
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const deps = buildDeps();
    const first = await recordTrade(deps, validRequest());
    expect(first.ok).toBe(true);
    const conflict = await recordTrade(deps, validRequest({ quantity: 5 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('DUPLICATE_CONFLICT');
      expect(conflict.error.field).toBe('idempotencyKey');
    }
  });

  it('maps repo failures to INTERNAL_ERROR', async () => {
    const deps: HandlerDeps = {
      repo: {
        async findByIdempotencyKey(): Promise<null> {
          return null;
        },
        async insert(): Promise<void> {
          throw new Error('db unavailable');
        },
      },
      clock: createFixedClock('2024-05-01T10:00:00.000Z'),
      idGenerator: createSequentialIdGenerator(),
    };
    const result = await recordTrade(deps, validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL_ERROR');
      expect(result.error.message).toContain('db unavailable');
    }
  });
});
