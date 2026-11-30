import { describe, expect, it } from 'vitest';
import {
  handleRetireQuote,
  InMemoryIdempotencyRepo,
  InMemoryQuoteRepo,
  retireQuote,
  type QuoteRecord,
  type RetireDeps,
} from './quote.retire.handler.js';

const FIXED_NOW = new Date('2024-06-01T12:00:00.000Z');

function makeDeps(seed?: QuoteRecord): { deps: RetireDeps; quoteRepo: InMemoryQuoteRepo; idempotencyRepo: InMemoryIdempotencyRepo } {
  const quoteRepo = new InMemoryQuoteRepo();
  const idempotencyRepo = new InMemoryIdempotencyRepo();
  if (seed !== undefined) {
    quoteRepo.seed(seed);
  }
  return {
    deps: { quoteRepo, idempotencyRepo, now: () => FIXED_NOW },
    quoteRepo,
    idempotencyRepo,
  };
}

const ACTIVE_QUOTE: QuoteRecord = {
  quoteId: 'q-1001',
  tenantId: 't-001',
  status: 'active',
  version: 3,
  retiredAt: null,
  retireReason: null,
};

describe('quote.retire handler', () => {
  it('retires an active quote on the happy path', async () => {
    const { deps } = makeDeps(ACTIVE_QUOTE);
    const result = await retireQuote(
      { quoteId: 'q-1001', tenantId: 't-001', reason: 'superseded by new pricing', expectedVersion: 3 },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('retired');
    expect(result.data.version).toBe(4);
    expect(result.data.retiredAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.retireReason).toBe('superseded by new pricing');
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await deps.quoteRepo.findById('t-001', 'q-1001');
    expect(stored?.status).toBe('retired');
    expect(stored?.version).toBe(4);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT and 400', async () => {
    const { deps } = makeDeps(ACTIVE_QUOTE);

    const missingQuoteId = await retireQuote({ tenantId: 't-001' }, deps);
    expect(missingQuoteId.ok).toBe(false);
    if (!missingQuoteId.ok) {
      expect(missingQuoteId.error.code).toBe('INVALID_ARGUMENT');
      expect(missingQuoteId.error.details?.field).toBe('quoteId');
    }

    const badVersion = await retireQuote({ quoteId: 'q-1001', tenantId: 't-001', expectedVersion: 0 }, deps);
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
      expect(badVersion.error.details?.field).toBe('expectedVersion');
    }

    const notAnObject = await retireQuote('nope', deps);
    expect(notAnObject.ok).toBe(false);
    if (!notAnObject.ok) {
      expect(notAnObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const httpResult = await handleRetireQuote({ quoteId: '', tenantId: 't-001' }, deps, { requestId: 'req-1' });
    expect(httpResult.status).toBe(400);
    expect(httpResult.requestId).toBe('req-1');
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const { deps } = makeDeps(ACTIVE_QUOTE);
    const payload = { quoteId: 'q-1001', tenantId: 't-001', reason: 'dup', idempotencyKey: 'idem-abc' };

    const first = await retireQuote(payload, deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotentReplay).toBe(false);
    expect(first.data.version).toBe(4);

    const second = await retireQuote(payload, deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(4);
    expect(second.data.retiredAt).toBe(first.data.retiredAt);

    const stored = await deps.quoteRepo.findById('t-001', 'q-1001');
    expect(stored?.version).toBe(4);
  });

  it('returns QUOTE_NOT_FOUND for unknown quote and QUOTE_ALREADY_RETIRED for retired quote', async () => {
    const { deps } = makeDeps(ACTIVE_QUOTE);

    const notFound = await retireQuote({ quoteId: 'q-9999', tenantId: 't-001' }, deps);
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('QUOTE_NOT_FOUND');
    }

    const first = await retireQuote({ quoteId: 'q-1001', tenantId: 't-001' }, deps);
    expect(first.ok).toBe(true);

    const again = await retireQuote({ quoteId: 'q-1001', tenantId: 't-001' }, deps);
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.code).toBe('QUOTE_ALREADY_RETIRED');
    }

    const httpResult = await handleRetireQuote({ quoteId: 'q-1001', tenantId: 't-001' }, deps);
    expect(httpResult.status).toBe(409);
  });

  it('detects version conflicts and idempotency key reuse across quotes', async () => {
    const { deps } = makeDeps(ACTIVE_QUOTE);

    const conflict = await retireQuote({ quoteId: 'q-1001', tenantId: 't-001', expectedVersion: 2 }, deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
      expect(conflict.error.details?.actualVersion).toBe(3);
    }

    const ok = await retireQuote({ quoteId: 'q-1001', tenantId: 't-001', idempotencyKey: 'idem-xyz' }, deps);
    expect(ok.ok).toBe(true);

    const reused = await retireQuote({ quoteId: 'q-2002', tenantId: 't-001', idempotencyKey: 'idem-xyz' }, deps);
    expect(reused.ok).toBe(false);
    if (!reused.ok) {
      expect(reused.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
