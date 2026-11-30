import { describe, expect, it } from 'vitest';
import {
  InMemoryQuoteRepo,
  QuotePublishError,
  QuotePublishService,
  createQuotePublishHandler,
  newQuoteId,
  type Clock,
  type QuoteRecord,
} from './quote.publish.handler.js';

function fixedClock(iso: string): Clock {
  return { now: () => new Date(iso) };
}

function seedRecord(overrides: Partial<QuoteRecord> = {}): QuoteRecord {
  return {
    quoteId: 'q-1',
    tenantId: 't-1',
    status: 'DRAFT',
    version: 1,
    publishedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function setup(record: QuoteRecord = seedRecord()) {
  const repo = new InMemoryQuoteRepo();
  await repo.save(record);
  const service = new QuotePublishService(repo, fixedClock('2024-02-01T10:00:00.000Z'));
  const handler = createQuotePublishHandler({ service });
  return { repo, service, handler };
}

describe('quote.publish handler', () => {
  it('publishes a draft quote (happy path)', async () => {
    const { handler, repo } = await setup();
    const result = await handler({
      quoteId: 'q-1',
      tenantId: 't-1',
      idempotencyKey: 'idem-1',
      expectedVersion: 1,
      actorId: 'user-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('PUBLISHED');
    expect(result.data.version).toBe(2);
    expect(result.data.publishedAt).toBe('2024-02-01T10:00:00.000Z');
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await repo.findById('t-1', 'q-1');
    expect(stored?.status).toBe('PUBLISHED');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid input with INVALID_REQUEST', async () => {
    const { handler } = await setup();

    const missing = await handler({ tenantId: 't-1', idempotencyKey: 'idem-1' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_REQUEST');

    const badVersion = await handler({
      quoteId: 'q-1',
      tenantId: 't-1',
      idempotencyKey: 'idem-1',
      expectedVersion: -3,
    });
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) return;
    expect(badVersion.error.code).toBe('INVALID_REQUEST');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_REQUEST');
  });

  it('returns the same result for a duplicate idempotency key', async () => {
    const { handler } = await setup();
    const payload = { quoteId: 'q-1', tenantId: 't-1', idempotencyKey: 'idem-dup' };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotentReplay).toBe(false);

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.version).toBe(first.data.version);
    expect(second.data.publishedAt).toBe(first.data.publishedAt);
  });

  it('reports VERSION_CONFLICT and QUOTE_NOT_FOUND', async () => {
    const { handler } = await setup();

    const conflict = await handler({
      quoteId: 'q-1',
      tenantId: 't-1',
      idempotencyKey: 'idem-c',
      expectedVersion: 99,
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const missing = await handler({ quoteId: 'q-x', tenantId: 't-1', idempotencyKey: 'idem-m' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('QUOTE_NOT_FOUND');
  });

  it('service throws QuotePublishError for archived quotes', async () => {
    const { service } = await setup(seedRecord({ status: 'ARCHIVED' }));
    await expect(
      service.publish({ quoteId: 'q-1', tenantId: 't-1', idempotencyKey: 'idem-a' }),
    ).rejects.toBeInstanceOf(QuotePublishError);
  });

  it('newQuoteId returns unique ids', () => {
    const a = newQuoteId();
    const b = newQuoteId();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(0);
  });
});
