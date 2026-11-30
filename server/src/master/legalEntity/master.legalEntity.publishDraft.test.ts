import { describe, expect, it } from 'vitest';
import {
  publishDraft,
  type HandlerDeps,
  type LegalEntityDraftRecord,
  type LegalEntityRepo,
  type PublishReceiptRecord,
} from './master.legalEntity.publishDraft.handler.js';

interface InMemoryRepo extends LegalEntityRepo {
  drafts: Map<string, LegalEntityDraftRecord>;
  receipts: Map<string, PublishReceiptRecord>;
  publishCalls: number;
}

function createRepo(seed: LegalEntityDraftRecord[] = []): InMemoryRepo {
  const drafts = new Map<string, LegalEntityDraftRecord>();
  for (const d of seed) {
    drafts.set(d.legalEntityId, { ...d });
  }
  const receipts = new Map<string, PublishReceiptRecord>();
  const repo: InMemoryRepo = {
    drafts,
    receipts,
    publishCalls: 0,
    async findDraft(legalEntityId: string) {
      const found = drafts.get(legalEntityId);
      return found ? { ...found } : null;
    },
    async findReceiptByIdempotencyKey(idempotencyKey: string) {
      const found = receipts.get(idempotencyKey);
      return found ? { ...found } : null;
    },
    async publishDraft(legalEntityId: string, draftVersion: number, publishedAt: string) {
      repo.publishCalls += 1;
      const current = drafts.get(legalEntityId);
      if (!current) {
        throw new Error('draft disappeared');
      }
      if (current.draftVersion !== draftVersion) {
        throw new Error('version changed concurrently');
      }
      const updated: LegalEntityDraftRecord = {
        ...current,
        status: 'published',
        publishedVersion: draftVersion,
        publishedAt,
      };
      drafts.set(legalEntityId, updated);
      return { ...updated };
    },
    async saveReceipt(receipt: PublishReceiptRecord) {
      receipts.set(receipt.idempotencyKey, { ...receipt });
    },
  };
  return repo;
}

function createDeps(repo: LegalEntityRepo): HandlerDeps {
  let seq = 0;
  return {
    repo,
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    idGenerator: {
      next: () => {
        seq += 1;
        return `receipt-${seq}`;
      },
    },
  };
}

const baseDraft: LegalEntityDraftRecord = {
  legalEntityId: 'LE-001',
  draftVersion: 3,
  status: 'draft',
  publishedVersion: null,
  publishedAt: null,
};

const validRequest = {
  legalEntityId: 'LE-001',
  draftVersion: 3,
  idempotencyKey: 'idem-key-0001',
  operatorId: 'user-42',
};

describe('master.legalEntity.publishDraft', () => {
  it('publishes a draft and returns a receipt (happy path)', async () => {
    const repo = createRepo([baseDraft]);
    const deps = createDeps(repo);

    const result = await publishDraft(validRequest, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('published');
    expect(result.data.legalEntityId).toBe('LE-001');
    expect(result.data.publishedVersion).toBe(3);
    expect(result.data.publishedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.receiptId).toBe('receipt-1');
    expect(result.data.idempotencyKey).toBe('idem-key-0001');
    expect(repo.publishCalls).toBe(1);
    expect(repo.drafts.get('LE-001')?.status).toBe('published');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = createRepo([baseDraft]);
    const deps = createDeps(repo);

    const cases: unknown[] = [
      null,
      'not-an-object',
      { ...validRequest, legalEntityId: '' },
      { ...validRequest, draftVersion: 0 },
      { ...validRequest, draftVersion: 1.5 },
      { ...validRequest, idempotencyKey: 'short' },
      { ...validRequest, operatorId: 123 },
      { ...validRequest, effectiveFrom: 'not-a-date' },
    ];

    for (const bad of cases) {
      const result = await publishDraft(bad, deps);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
    expect(repo.publishCalls).toBe(0);
  });

  it('is idempotent on repeated submission with the same idempotencyKey', async () => {
    const repo = createRepo([baseDraft]);
    const deps = createDeps(repo);

    const first = await publishDraft(validRequest, deps);
    const second = await publishDraft(validRequest, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.data.resultKind).toBe('published');
    expect(second.data.resultKind).toBe('already_published');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.publishedVersion).toBe(first.data.publishedVersion);
    expect(repo.publishCalls).toBe(1);
  });

  it('returns NOT_FOUND when the draft does not exist', async () => {
    const repo = createRepo([]);
    const deps = createDeps(repo);

    const result = await publishDraft(validRequest, deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('returns VERSION_CONFLICT when draftVersion mismatches', async () => {
    const repo = createRepo([{ ...baseDraft, draftVersion: 5 }]);
    const deps = createDeps(repo);

    const result = await publishDraft(validRequest, deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('VERSION_CONFLICT');
    expect(result.error.details).toEqual({ expected: 5, actual: 3 });
  });

  it('rejects reuse of an idempotencyKey for a different request', async () => {
    const repo = createRepo([baseDraft]);
    const deps = createDeps(repo);

    const first = await publishDraft(validRequest, deps);
    expect(first.ok).toBe(true);

    const conflicting = await publishDraft(
      { ...validRequest, legalEntityId: 'LE-002' },
      deps,
    );
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) return;
    expect(conflicting.error.code).toBe('INVALID_ARGUMENT');
  });
});
