import { describe, expect, it } from 'vitest';
import {
  InMemoryPartnerPublishDraftRepo,
  createPublishDraftHandler,
  type DraftRecord,
} from './master.partner.publishDraft.handler.js';

const fixedNow = () => new Date('2024-01-01T00:00:00.000Z');

function buildHandler(seed: DraftRecord[] = []) {
  const repo = new InMemoryPartnerPublishDraftRepo(seed);
  let counter = 0;
  const handler = createPublishDraftHandler({
    repo,
    now: fixedNow,
    newReceiptId: () => `receipt-${++counter}`,
  });
  return { repo, handler };
}

const baseDraft: DraftRecord = {
  draftId: 'draft-1',
  partnerId: 'partner-1',
  status: 'draft',
};

describe('master.partner.publishDraft handler', () => {
  it('publishes a draft successfully (normal path)', async () => {
    const { handler, repo } = buildHandler([baseDraft]);
    const res = await handler({
      partnerId: 'partner-1',
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      operatorId: 'op-1',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.status).toBe('published');
    expect(res.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.data.receiptId).toBe('receipt-1');
    const stored = await repo.findDraft('draft-1');
    expect(stored?.status).toBe('published');
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler([baseDraft]);
    const missing = await handler({ partnerId: 'partner-1', draftId: 'draft-1' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.code).toBe('INVALID_ARGUMENT');

    const blank = await handler({ partnerId: '  ', draftId: 'draft-1', idempotencyKey: 'idem-x' });
    expect(blank.ok).toBe(false);
    if (blank.ok) return;
    expect(blank.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with same key', async () => {
    const { handler } = buildHandler([baseDraft]);
    const req = { partnerId: 'partner-1', draftId: 'draft-1', idempotencyKey: 'idem-dup' };
    const first = await handler(req);
    const second = await handler(req);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.resultKind).toBe(first.data.resultKind);
    expect(second.data.publishedAt).toBe(first.data.publishedAt);
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const { handler } = buildHandler([]);
    const res = await handler({ partnerId: 'partner-1', draftId: 'missing', idempotencyKey: 'idem-2' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('DRAFT_NOT_FOUND');
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused for different draft', async () => {
    const { handler } = buildHandler([
      baseDraft,
      { draftId: 'draft-2', partnerId: 'partner-1', status: 'draft' },
    ]);
    const first = await handler({ partnerId: 'partner-1', draftId: 'draft-1', idempotencyKey: 'idem-c' });
    expect(first.ok).toBe(true);
    const conflict = await handler({ partnerId: 'partner-1', draftId: 'draft-2', idempotencyKey: 'idem-c' });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
