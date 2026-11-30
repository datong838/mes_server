import { describe, it, expect } from 'vitest';
import {
  createPublishDraftHandler,
  InMemoryDraftRepo,
  InMemoryReceiptRepo,
  type DraftRecord,
} from './master.site.publishDraft.handler.js';

function makeDeps(seed: DraftRecord[] = []) {
  const draftRepo = new InMemoryDraftRepo(seed);
  const receiptRepo = new InMemoryReceiptRepo();
  const handler = createPublishDraftHandler({
    draftRepo,
    receiptRepo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
  return { handler, draftRepo, receiptRepo };
}

const baseDraft: DraftRecord = {
  siteId: 'site-1',
  draftId: 'draft-1',
  version: 3,
  published: false,
};

describe('master.site.publishDraft handler', () => {
  it('publishes a draft successfully (normal path)', async () => {
    const { handler, draftRepo } = makeDeps([baseDraft]);
    const res = await handler({
      siteId: 'site-1',
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      version: 3,
      publishNote: 'go live',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status).toBe(200);
    expect(res.body.resultKind).toBe('published');
    expect(res.body.siteId).toBe('site-1');
    expect(res.body.draftId).toBe('draft-1');
    expect(res.body.version).toBe(4);
    expect(res.body.publishedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.body.receiptId.startsWith('rcpt_')).toBe(true);

    const stored = await draftRepo.findDraft('site-1', 'draft-1');
    expect(stored?.published).toBe(true);
    expect(stored?.version).toBe(4);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = makeDeps([baseDraft]);

    const missingSite = await handler({ draftId: 'draft-1', idempotencyKey: 'idem-x' });
    expect(missingSite.ok).toBe(false);
    if (!missingSite.ok) {
      expect(missingSite.status).toBe(400);
      expect(missingSite.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({
      siteId: 'site-1',
      draftId: 'draft-1',
      idempotencyKey: 'idem-y',
      version: 0,
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.status).toBe(400);
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.status).toBe(400);
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const { handler } = makeDeps([baseDraft]);
    const req = {
      siteId: 'site-1',
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      version: 3,
    };

    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.body.resultKind).toBe('published');
    expect(second.body.resultKind).toBe('replayed');
    expect(second.body.receiptId).toBe(first.body.receiptId);
    expect(second.body.version).toBe(first.body.version);
  });

  it('returns 409 on idempotency key reuse with different payload', async () => {
    const { handler } = makeDeps([baseDraft]);
    const first = await handler({
      siteId: 'site-1',
      draftId: 'draft-1',
      idempotencyKey: 'idem-conflict',
      version: 3,
    });
    expect(first.ok).toBe(true);

    const conflict = await handler({
      siteId: 'site-1',
      draftId: 'draft-1',
      idempotencyKey: 'idem-conflict',
      version: 3,
      publishNote: 'different',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.status).toBe(409);
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('returns 404 for unknown draft and 409 for version mismatch', async () => {
    const { handler } = makeDeps([baseDraft]);

    const notFound = await handler({
      siteId: 'site-1',
      draftId: 'missing',
      idempotencyKey: 'idem-nf',
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.status).toBe(404);
      expect(notFound.error.code).toBe('DRAFT_NOT_FOUND');
    }

    const mismatch = await handler({
      siteId: 'site-1',
      draftId: 'draft-1',
      idempotencyKey: 'idem-vm',
      version: 99,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.status).toBe(409);
      expect(mismatch.error.code).toBe('VERSION_CONFLICT');
    }
  });
});
