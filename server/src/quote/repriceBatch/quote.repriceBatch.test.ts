import { describe, expect, it } from 'vitest';
import {
  createRepriceBatchHandler,
  type QuoteRecord,
  type RepriceBatchResponse,
  type RepriceRepo,
} from './quote.repriceBatch.handler.js';

interface FakeState {
  quotes: QuoteRecord[];
  batches: Map<string, RepriceBatchResponse>;
  saved: Array<{ quoteId: string; newPrice: number; expectedVersion: number }>;
}

function createFakeRepo(initial: QuoteRecord[]): { repo: RepriceRepo; state: FakeState } {
  const state: FakeState = {
    quotes: initial.map((q) => ({ ...q })),
    batches: new Map<string, RepriceBatchResponse>(),
    saved: [],
  };

  const repo: RepriceRepo = {
    async getQuotes(tenantId: string, quoteIds: string[]): Promise<QuoteRecord[]> {
      const wanted = new Set(quoteIds);
      return state.quotes.filter((q) => q.tenantId === tenantId && wanted.has(q.quoteId));
    },
    async saveRepriced(
      _tenantId: string,
      updates: Array<{ quoteId: string; newPrice: number; expectedVersion: number }>,
    ): Promise<void> {
      for (const u of updates) {
        state.saved.push({ ...u });
        const q = state.quotes.find((x) => x.quoteId === u.quoteId);
        if (q !== undefined) {
          q.basePrice = u.newPrice;
          q.version += 1;
        }
      }
    },
    async findBatch(_tenantId: string, batchId: string): Promise<RepriceBatchResponse | null> {
      return state.batches.get(batchId) ?? null;
    },
    async saveBatch(_tenantId: string, batchId: string, response: RepriceBatchResponse): Promise<void> {
      state.batches.set(batchId, response);
    },
  };

  return { repo, state };
}

const baseQuotes: QuoteRecord[] = [
  { quoteId: 'q-1', tenantId: 't-1', basePrice: 100, currency: 'CNY', version: 1 },
  { quoteId: 'q-2', tenantId: 't-1', basePrice: 200, currency: 'CNY', version: 3 },
];

describe('quote.repriceBatch handler', () => {
  it('reprices a batch successfully (normal path)', async () => {
    const { repo, state } = createFakeRepo(baseQuotes);
    const handler = createRepriceBatchHandler({ repo, newId: () => 'batch-fixed-1' });

    const result = await handler({
      tenantId: 't-1',
      items: [
        { quoteId: 'q-1', strategy: 'cost_plus', adjustmentPct: 10 },
        { quoteId: 'q-2', strategy: 'manual', fixedPrice: 150 },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.batchId).toBe('batch-fixed-1');
    expect(result.data.total).toBe(2);
    expect(result.data.repriced).toBe(2);
    expect(result.data.failed).toBe(0);
    expect(result.data.results[0]?.newPrice).toBe(110);
    expect(result.data.results[1]?.newPrice).toBe(150);
    expect(state.saved).toHaveLength(2);
    expect(state.batches.has('batch-fixed-1')).toBe(true);
  });

  it('rejects invalid arguments', async () => {
    const { repo } = createFakeRepo(baseQuotes);
    const handler = createRepriceBatchHandler({ repo, newId: () => 'batch-x' });

    const missingTenant = await handler({ items: [{ quoteId: 'q-1', strategy: 'market', adjustmentPct: 5 }] });
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) {
      expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');
    }

    const emptyItems = await handler({ tenantId: 't-1', items: [] });
    expect(emptyItems.ok).toBe(false);
    if (!emptyItems.ok) {
      expect(emptyItems.error.code).toBe('INVALID_ARGUMENT');
    }

    const badStrategy = await handler({
      tenantId: 't-1',
      items: [{ quoteId: 'q-1', strategy: 'unknown', adjustmentPct: 5 }],
    });
    expect(badStrategy.ok).toBe(false);
    if (!badStrategy.ok) {
      expect(badStrategy.error.code).toBe('INVALID_ARGUMENT');
    }

    const manualWithoutPrice = await handler({
      tenantId: 't-1',
      items: [{ quoteId: 'q-1', strategy: 'manual' }],
    });
    expect(manualWithoutPrice.ok).toBe(false);
    if (!manualWithoutPrice.ok) {
      expect(manualWithoutPrice.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate batch submission', async () => {
    const { repo, state } = createFakeRepo(baseQuotes);
    const handler = createRepriceBatchHandler({ repo, newId: () => 'batch-dup' });

    const payload = {
      tenantId: 't-1',
      batchId: 'batch-dup',
      items: [{ quoteId: 'q-1', strategy: 'cost_plus', adjustmentPct: 10 }],
    };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    const savedAfterFirst = state.saved.length;

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    expect(state.saved.length).toBe(savedAfterFirst);
  });

  it('marks unknown quotes as failed and skips unchanged prices', async () => {
    const { repo } = createFakeRepo(baseQuotes);
    const handler = createRepriceBatchHandler({ repo, newId: () => 'batch-mixed' });

    const result = await handler({
      tenantId: 't-1',
      items: [
        { quoteId: 'q-missing', strategy: 'market', adjustmentPct: 5 },
        { quoteId: 'q-1', strategy: 'cost_plus', adjustmentPct: 0 },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.failed).toBe(1);
    expect(result.data.skipped).toBe(1);
    expect(result.data.results[0]?.reason).toBe('QUOTE_NOT_FOUND');
    expect(result.data.results[1]?.reason).toBe('PRICE_UNCHANGED');
  });
});
