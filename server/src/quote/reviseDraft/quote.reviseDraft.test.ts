import { describe, expect, it } from 'vitest';

import {
  InMemoryQuoteDraftRepo,
  ReviseDraftHandler,
  type QuoteDraftRecord,
  type ReviseDraftRequest,
} from './quote.reviseDraft.handler.js';

function seedRecord(overrides: Partial<QuoteDraftRecord> = {}): QuoteDraftRecord {
  return {
    draftId: 'draft-1',
    tenantId: 'tenant-1',
    status: 'draft',
    revision: 1,
    currency: 'USD',
    lines: [{ lineId: 'l1', sku: 'SKU-1', quantity: 1, unitPrice: 10 }],
    updatedAt: '2024-01-01T00:00:00.000Z',
    requestFingerprint: 'seed',
    ...overrides,
  };
}

function validRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    tenantId: 'tenant-1',
    draftId: 'draft-1',
    expectedRevision: 1,
    currency: 'EUR',
    lines: [{ lineId: 'l1', sku: 'SKU-1', quantity: 3, unitPrice: 12.5 }],
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

async function setup(record: QuoteDraftRecord = seedRecord()): Promise<{
  repo: InMemoryQuoteDraftRepo;
  handler: ReviseDraftHandler;
}> {
  const repo = new InMemoryQuoteDraftRepo();
  await repo.seed(record);
  const handler = new ReviseDraftHandler({ repo });
  return { repo, handler };
}

describe('quote.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const { handler } = await setup();
    const result = await handler.handle(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.draftId).toBe('draft-1');
    expect(result.value.revision).toBe(2);
    expect(result.value.status).toBe('revised');
    expect(result.value.currency).toBe('EUR');
    expect(result.value.lines).toHaveLength(1);
    expect(result.value.lines[0]?.quantity).toBe(3);
    expect(result.value.idempotentReplay).toBe(false);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = await setup();

    const missingDraft = await handler.handle({ ...validRequest(), draftId: '' });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) {
      expect(missingDraft.error.code).toBe('INVALID_ARGUMENT');
    }

    const badLines = await handler.handle({
      ...validRequest(),
      lines: [{ lineId: 'l1', sku: 'SKU-1', quantity: 0, unitPrice: 10 }],
    });
    expect(badLines.ok).toBe(false);
    if (!badLines.ok) {
      expect(badLines.error.code).toBe('INVALID_ARGUMENT');
    }

    const badCurrency = await handler.handle({ ...validRequest(), currency: 'usd' });
    expect(badCurrency.ok).toBe(false);
    if (!badCurrency.ok) {
      expect(badCurrency.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays idempotently for a repeated submission', async () => {
    const { handler } = await setup();
    const first = await handler.handle(validRequest());
    expect(first.ok).toBe(true);

    const second = await handler.handle(validRequest());
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.value.revision).toBe(first.value.revision);
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.updatedAt).toBe(first.value.updatedAt);
  });

  it('rejects a stale expectedRevision with CONFLICT_REVISION', async () => {
    const { handler } = await setup();
    const result = await handler.handle(validRequest({ expectedRevision: 5 }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CONFLICT_REVISION');
    }
  });

  it('rejects a locked draft and a missing draft', async () => {
    const locked = await setup(seedRecord({ status: 'locked' }));
    const lockedResult = await locked.handler.handle(validRequest());
    expect(lockedResult.ok).toBe(false);
    if (!lockedResult.ok) {
      expect(lockedResult.error.code).toBe('DRAFT_LOCKED');
    }

    const missing = await setup();
    const missingResult = await missing.handler.handle(validRequest({ draftId: 'nope' }));
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.error.code).toBe('NOT_FOUND');
    }
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const { handler } = await setup();
    const first = await handler.handle(validRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler.handle(
      validRequest({ lines: [{ lineId: 'l1', sku: 'SKU-1', quantity: 9, unitPrice: 12.5 }] }),
    );
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('IDEMPOTENCY_MISMATCH');
    }
  });
});
