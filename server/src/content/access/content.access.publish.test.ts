import { describe, expect, it } from 'vitest';
import {
  createPublishHandler,
  type DraftRecord,
  type PublishReceiptRecord,
  type PublishRepo,
} from './content.access.publish.handler.js';

interface InMemoryRepo extends PublishRepo {
  drafts: Map<string, DraftRecord>;
  receipts: Map<string, PublishReceiptRecord>;
}

function makeRepo(seed: DraftRecord[] = []): InMemoryRepo {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seed) {
    drafts.set(d.id, { ...d });
  }
  const receipts = new Map<string, PublishReceiptRecord>();
  return {
    drafts,
    receipts,
    async findDraft(draftId: string): Promise<DraftRecord | null> {
      const d = drafts.get(draftId);
      return d ? { ...d } : null;
    },
    async findReceiptByIdempotencyKey(
      idempotencyKey: string,
    ): Promise<PublishReceiptRecord | null> {
      const r = receipts.get(idempotencyKey);
      return r ? { ...r } : null;
    },
    async markPublished(draftId: string, publishedAt: string): Promise<void> {
      const d = drafts.get(draftId);
      if (!d) {
        throw new Error(`draft ${draftId} vanished`);
      }
      drafts.set(draftId, { ...d, status: 'published', publishedAt });
    },
    async saveReceipt(receipt: PublishReceiptRecord): Promise<void> {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
}

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function makeHandler(repo: PublishRepo) {
  let counter = 0;
  return createPublishHandler({
    repo,
    now: () => FIXED_NOW,
    newId: () => `receipt-${++counter}`,
  });
}

describe('content.access.publish handler', () => {
  it('publishes a draft successfully (happy path)', async () => {
    const repo = makeRepo([{ id: 'draft-1', status: 'draft' }]);
    const handler = makeHandler(repo);

    const res = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-key-0001',
      publishedBy: 'user-42',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.draftId).toBe('draft-1');
    expect(res.data.idempotencyKey).toBe('idem-key-0001');
    expect(res.data.publishedAt).toBe(FIXED_NOW.toISOString());
    expect(repo.drafts.get('draft-1')?.status).toBe('published');
    expect(repo.receipts.has('idem-key-0001')).toBe(true);
  });

  it('rejects invalid arguments', async () => {
    const repo = makeRepo([{ id: 'draft-1', status: 'draft' }]);
    const handler = makeHandler(repo);

    const missingDraft = await handler({ idempotencyKey: 'idem-key-0001' });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) {
      expect(missingDraft.code).toBe('INVALID_ARGUMENT');
    }

    const badKey = await handler({ draftId: 'draft-1', idempotencyKey: 'x' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }

    expect(repo.receipts.size).toBe(0);
  });

  it('is idempotent on duplicate submission', async () => {
    const repo = makeRepo([{ id: 'draft-1', status: 'draft' }]);
    const handler = makeHandler(repo);

    const payload = { draftId: 'draft-1', idempotencyKey: 'idem-key-0002' };
    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.resultKind).toBe('published');
    expect(repo.receipts.size).toBe(1);
  });

  it('returns NOT_FOUND for unknown draft', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const res = await handler({
      draftId: 'missing',
      idempotencyKey: 'idem-key-0003',
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('NOT_FOUND');
    }
  });

  it('reports already_published for an already published draft', async () => {
    const repo = makeRepo([
      {
        id: 'draft-2',
        status: 'published',
        publishedAt: '2023-12-31T00:00:00.000Z',
      },
    ]);
    const handler = makeHandler(repo);

    const res = await handler({
      draftId: 'draft-2',
      idempotencyKey: 'idem-key-0004',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('already_published');
    expect(res.data.publishedAt).toBe('2023-12-31T00:00:00.000Z');
  });

  it('rejects idempotency key reuse across different drafts', async () => {
    const repo = makeRepo([
      { id: 'draft-a', status: 'draft' },
      { id: 'draft-b', status: 'draft' },
    ]);
    const handler = makeHandler(repo);

    const first = await handler({
      draftId: 'draft-a',
      idempotencyKey: 'idem-key-0005',
    });
    expect(first.ok).toBe(true);

    const second = await handler({
      draftId: 'draft-b',
      idempotencyKey: 'idem-key-0005',
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.code).toBe('CONFLICT');
    }
  });
});
