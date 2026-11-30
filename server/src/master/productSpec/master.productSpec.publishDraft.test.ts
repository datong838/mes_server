import { describe, expect, it } from 'vitest';
import {
  createInMemoryRepo,
  createPublishDraftHandler,
  validatePublishDraftRequest,
  type Clock,
  type DraftRecord,
  type IdGenerator,
  type PublishReceiptRecord,
} from './master.productSpec.publishDraft.handler.js';

const fixedClock: Clock = { now: () => new Date('2024-05-01T10:00:00.000Z') };

function seqIds(prefix: string): IdGenerator {
  let n = 0;
  return { next: () => `${prefix}-${++n}` };
}

function draft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-001',
    status: 'draft',
    version: 3,
    publishedVersion: null,
    publishedAt: null,
    ...overrides,
  };
}

function receipt(overrides: Partial<PublishReceiptRecord> = {}): PublishReceiptRecord {
  return {
    receiptId: 'receipt-existing',
    idempotencyKey: 'idem-key-0001',
    draftId: 'draft-001',
    version: 3,
    publishedAt: '2024-04-30T00:00:00.000Z',
    ...overrides,
  };
}

describe('master.productSpec.publishDraft handler', () => {
  it('publishes a draft on the happy path', async () => {
    const repo = createInMemoryRepo({ drafts: [draft()] });
    const handler = createPublishDraftHandler({ repo, clock: fixedClock, idGenerator: seqIds('receipt') });

    const result = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0001', version: 3 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('published');
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.draftId).toBe('draft-001');
    expect(result.value.version).toBe(3);
    expect(result.value.publishedAt).toBe('2024-05-01T10:00:00.000Z');

    const stored = await repo.findDraft('draft-001');
    expect(stored?.status).toBe('published');
    expect(stored?.publishedVersion).toBe(3);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = createInMemoryRepo({ drafts: [draft()] });
    const handler = createPublishDraftHandler({ repo, clock: fixedClock, idGenerator: seqIds('receipt') });

    const missingDraftId = await handler({ idempotencyKey: 'idem-key-0001' });
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) expect(missingDraftId.error.code).toBe('INVALID_ARGUMENT');

    const shortKey = await handler({ draftId: 'draft-001', idempotencyKey: 'short' });
    expect(shortKey.ok).toBe(false);
    if (!shortKey.ok) expect(shortKey.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0001', version: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const direct = validatePublishDraftRequest(null);
    expect(direct.ok).toBe(false);
  });

  it('is idempotent on repeated submission with the same idempotencyKey', async () => {
    const repo = createInMemoryRepo({ drafts: [draft()] });
    const handler = createPublishDraftHandler({ repo, clock: fixedClock, idGenerator: seqIds('receipt') });

    const first = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0001' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0001' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.resultKind).toBe('already_published');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.publishedAt).toBe(first.value.publishedAt);
  });

  it('returns DRAFT_NOT_FOUND for unknown draft and VERSION_CONFLICT for stale version', async () => {
    const repo = createInMemoryRepo({ drafts: [draft()] });
    const handler = createPublishDraftHandler({ repo, clock: fixedClock, idGenerator: seqIds('receipt') });

    const notFound = await handler({ draftId: 'draft-404', idempotencyKey: 'idem-key-0002' });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe('DRAFT_NOT_FOUND');

    const conflict = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0003', version: 99 });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('VERSION_CONFLICT');
  });

  it('rejects reusing an idempotencyKey for a different draft', async () => {
    const repo = createInMemoryRepo({
      drafts: [draft(), draft({ draftId: 'draft-002' })],
      receipts: [receipt({ idempotencyKey: 'idem-key-0001', draftId: 'draft-001' })],
    });
    const handler = createPublishDraftHandler({ repo, clock: fixedClock, idGenerator: seqIds('receipt') });

    const result = await handler({ draftId: 'draft-002', idempotencyKey: 'idem-key-0001' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_ARGUMENT');
  });
});
