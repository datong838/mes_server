import { describe, expect, it } from 'vitest';
import {
  InMemoryQuoteRepo,
  handleQuoteSupersede,
  type Clock,
  type IdGenerator,
  type QuoteRecord,
} from './quote.supersede.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

const fixedClock: Clock = { now: () => FIXED_NOW };

function seqIds(prefix: string): IdGenerator {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `${prefix}-${n}`;
    },
  };
}

function seedQuote(repo: InMemoryQuoteRepo, overrides: Partial<QuoteRecord> = {}): QuoteRecord {
  const record: QuoteRecord = {
    id: 'q-1',
    tenantId: 't-1',
    quoteNo: 'QT-100',
    version: 1,
    status: 'active',
    supersededBy: null,
    updatedAt: FIXED_NOW.toISOString(),
    ...overrides,
  };
  repo.seed(record);
  return record;
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 't-1',
    quoteId: 'q-1',
    expectedVersion: 1,
    idempotencyKey: 'idem-1',
    operatorId: 'u-1',
    ...overrides,
  };
}

describe('quote.supersede handler', () => {
  it('正常路径：替代成功并生成新版本', async () => {
    const repo = new InMemoryQuoteRepo();
    seedQuote(repo);

    const res = await handleQuoteSupersede(validBody(), {
      repo,
      clock: fixedClock,
      ids: seqIds('new'),
    });

    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.supersededQuoteId).toBe('q-1');
    expect(body.newQuoteId).toBe('new-1');
    expect(body.newQuoteNo).toBe('QT-100-v2');
    expect(body.newVersion).toBe(2);
    expect(body.status).toBe('superseded');
    expect(body.idempotentReplay).toBe(false);

    const old = await repo.findById('t-1', 'q-1');
    expect(old?.status).toBe('superseded');
    expect(old?.supersededBy).toBe('new-1');

    const created = await repo.findById('t-1', 'new-1');
    expect(created?.version).toBe(2);
    expect(created?.status).toBe('draft');
  });

  it('参数非法：缺少 tenantId 返回 400 与错误码', async () => {
    const repo = new InMemoryQuoteRepo();
    seedQuote(repo);

    const res = await handleQuoteSupersede(validBody({ tenantId: '' }), { repo });
    expect(res.status).toBe(400);
    const body = res.body as Record<string, unknown>;
    expect(body.code).toBe('QUOTE_INVALID_ARGUMENT');
    expect((body.details as Record<string, unknown>).field).toBe('tenantId');
  });

  it('参数非法：expectedVersion 非正整数返回 400', async () => {
    const repo = new InMemoryQuoteRepo();
    seedQuote(repo);

    const res = await handleQuoteSupersede(validBody({ expectedVersion: 0 }), { repo });
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).code).toBe('QUOTE_INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：同一 idempotencyKey 返回同一结果且标记 replay', async () => {
    const repo = new InMemoryQuoteRepo();
    seedQuote(repo);
    const ctx = { repo, clock: fixedClock, ids: seqIds('new') };

    const first = await handleQuoteSupersede(validBody(), ctx);
    expect(first.status).toBe(200);
    const firstBody = first.body as Record<string, unknown>;
    expect(firstBody.idempotentReplay).toBe(false);

    const second = await handleQuoteSupersede(validBody(), ctx);
    expect(second.status).toBe(200);
    const secondBody = second.body as Record<string, unknown>;
    expect(secondBody.idempotentReplay).toBe(true);
    expect(secondBody.newQuoteId).toBe(firstBody.newQuoteId);
    expect(secondBody.newQuoteNo).toBe(firstBody.newQuoteNo);
    expect(secondBody.newVersion).toBe(firstBody.newVersion);
  });

  it('目标不存在返回 404', async () => {
    const repo = new InMemoryQuoteRepo();
    const res = await handleQuoteSupersede(validBody({ quoteId: 'missing' }), { repo });
    expect(res.status).toBe(404);
    expect((res.body as Record<string, unknown>).code).toBe('QUOTE_NOT_FOUND');
  });

  it('版本冲突返回 409', async () => {
    const repo = new InMemoryQuoteRepo();
    seedQuote(repo, { version: 3 });
    const res = await handleQuoteSupersede(validBody({ expectedVersion: 1 }), { repo });
    expect(res.status).toBe(409);
    expect((res.body as Record<string, unknown>).code).toBe('QUOTE_VERSION_CONFLICT');
  });

  it('已被替代返回 409', async () => {
    const repo = new InMemoryQuoteRepo();
    seedQuote(repo, { status: 'superseded', supersededBy: 'q-9' });
    const res = await handleQuoteSupersede(validBody(), { repo });
    expect(res.status).toBe(409);
    expect((res.body as Record<string, unknown>).code).toBe('QUOTE_ALREADY_SUPERSEDED');
  });
});
