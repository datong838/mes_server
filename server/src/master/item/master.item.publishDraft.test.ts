import { describe, expect, it } from 'vitest';
import {
  publishDraft,
  type DraftRepository,
  type ItemDraftRecord,
  type PublishDraftDeps,
  type PublishDraftResponse,
  type ReceiptRepository,
} from './master.item.publishDraft.handler.js';

class InMemoryDrafts implements DraftRepository {
  private readonly store = new Map<string, ItemDraftRecord>();

  constructor(seed: ItemDraftRecord[]) {
    for (const d of seed) {
      this.store.set(`${d.tenantId}:${d.draftId}`, { ...d });
    }
  }

  async findById(draftId: string, tenantId: string): Promise<ItemDraftRecord | null> {
    const found = this.store.get(`${tenantId}:${draftId}`);
    return found ? { ...found } : null;
  }

  async markPublished(
    draftId: string,
    tenantId: string,
    nextVersion: number,
  ): Promise<ItemDraftRecord> {
    const key = `${tenantId}:${draftId}`;
    const current = this.store.get(key);
    if (!current) {
      throw new Error('draft missing');
    }
    const updated: ItemDraftRecord = { ...current, status: 'PUBLISHED', version: nextVersion };
    this.store.set(key, updated);
    return { ...updated };
  }
}

class InMemoryReceipts implements ReceiptRepository {
  private readonly store = new Map<string, PublishDraftResponse>();

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PublishDraftResponse | null> {
    const found = this.store.get(`${tenantId}:${idempotencyKey}`);
    return found ? { ...found } : null;
  }

  async save(tenantId: string, receipt: PublishDraftResponse): Promise<void> {
    this.store.set(`${tenantId}:${receipt.idempotencyKey}`, { ...receipt });
  }
}

function makeDeps(seed: ItemDraftRecord[]): PublishDraftDeps {
  let counter = 0;
  return {
    drafts: new InMemoryDrafts(seed),
    receipts: new InMemoryReceipts(),
    newId: () => `receipt-${++counter}`,
  };
}

const baseDraft: ItemDraftRecord = {
  draftId: 'draft-1',
  tenantId: 'tenant-1',
  status: 'DRAFT',
  version: 1,
};

describe('master.item.publishDraft', () => {
  it('publishes a draft and returns a receipt', async () => {
    const deps = makeDeps([baseDraft]);
    const result = await publishDraft(
      { draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'key-1' },
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('PUBLISHED');
    expect(result.value.status).toBe('PUBLISHED');
    expect(result.value.version).toBe(2);
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.idempotencyKey).toBe('key-1');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([baseDraft]);
    const missing = await publishDraft({ tenantId: 'tenant-1', idempotencyKey: 'k' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await publishDraft(
      { draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'k', expectedVersion: -1 },
      deps,
    );
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await publishDraft(null, deps);
    expect(notObject.ok).toBe(false);
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = makeDeps([baseDraft]);
    const req = { draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'key-1' };
    const first = await publishDraft(req, deps);
    const second = await publishDraft(req, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.resultKind).toBe('ALREADY_PUBLISHED');
    expect(second.value.version).toBe(first.value.version);
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const deps = makeDeps([]);
    const result = await publishDraft(
      { draftId: 'missing', tenantId: 'tenant-1', idempotencyKey: 'key-x' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DRAFT_NOT_FOUND');
    }
  });

  it('detects version conflicts and idempotency key reuse', async () => {
    const deps = makeDeps([baseDraft]);
    const conflict = await publishDraft(
      { draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'key-1', expectedVersion: 5 },
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
    }

    await publishDraft(
      { draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'key-1' },
      deps,
    );
    const reuse = await publishDraft(
      { draftId: 'draft-2', tenantId: 'tenant-1', idempotencyKey: 'key-1' },
      deps,
    );
    expect(reuse.ok).toBe(false);
    if (!reuse.ok) {
      expect(reuse.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
