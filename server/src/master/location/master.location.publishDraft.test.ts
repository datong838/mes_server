import { describe, expect, it } from 'vitest';
import {
  handler,
  publishDraft,
  validateRequest,
  type DraftRecord,
  type HandlerDeps,
  type IdempotencyRecord,
  type MasterLocationRepo,
  type PublishDraftRequest,
} from './master.location.publishDraft.handler.js';

class InMemoryRepo implements MasterLocationRepo {
  drafts = new Map<string, DraftRecord>();
  idempotency = new Map<string, IdempotencyRecord>();

  constructor(seed: DraftRecord[] = []) {
    for (const d of seed) {
      this.drafts.set(d.draftId, { ...d });
    }
  }

  async findDraft(draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(draftId);
    return found ? { ...found } : undefined;
  }

  async markPublished(draftId: string, publishedAt: string, receiptId: string): Promise<DraftRecord> {
    const current = this.drafts.get(draftId);
    if (!current) {
      throw new Error(`draft ${draftId} disappeared`);
    }
    const updated: DraftRecord = {
      ...current,
      status: 'published',
      version: current.version + 1,
      publishedAt,
      publishedReceiptId: receiptId,
    };
    this.drafts.set(draftId, updated);
    return { ...updated };
  }

  async findIdempotency(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    const found = this.idempotency.get(idempotencyKey);
    return found ? { ...found, response: { ...found.response } } : undefined;
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(record.idempotencyKey, { ...record, response: { ...record.response } });
  }
}

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function makeDeps(repo: MasterLocationRepo): HandlerDeps {
  let counter = 0;
  return {
    repo,
    clock: { now: () => FIXED_NOW },
    idGen: { next: () => `receipt-${++counter}` },
  };
}

const baseDraft: DraftRecord = {
  draftId: 'draft-001',
  locationCode: 'WH-SH-01',
  status: 'draft',
  version: 1,
};

const validReq: PublishDraftRequest = {
  draftId: 'draft-001',
  idempotencyKey: 'idem-key-0001',
  operatorId: 'user-42',
};

describe('master.location.publishDraft validateRequest', () => {
  it('accepts a well-formed request', () => {
    const result = validateRequest(validReq);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.draftId).toBe('draft-001');
      expect(result.data.idempotencyKey).toBe('idem-key-0001');
    }
  });

  it('rejects missing draftId', () => {
    const result = validateRequest({ idempotencyKey: 'idem-key-0001' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
      expect(result.error.details?.['field']).toBe('draftId');
    }
  });

  it('rejects too-short idempotencyKey', () => {
    const result = validateRequest({ draftId: 'draft-001', idempotencyKey: 'short' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
      expect(result.error.details?.['field']).toBe('idempotencyKey');
    }
  });

  it('rejects malformed effectiveFrom', () => {
    const result = validateRequest({ ...validReq, effectiveFrom: 'not-a-date' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['field']).toBe('effectiveFrom');
    }
  });
});

describe('master.location.publishDraft handler', () => {
  it('publishes a draft on the happy path', async () => {
    const repo = new InMemoryRepo([baseDraft]);
    const result = await handler(validReq, makeDeps(repo));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('published');
      expect(result.data.draftId).toBe('draft-001');
      expect(result.data.locationCode).toBe('WH-SH-01');
      expect(result.data.version).toBe(2);
      expect(result.data.publishedAt).toBe(FIXED_NOW.toISOString());
      expect(result.data.receiptId).toBe('receipt-1');
    }
    const stored = await repo.findDraft('draft-001');
    expect(stored?.status).toBe('published');
  });

  it('returns INVALID_ARGUMENT for a non-object body', async () => {
    const repo = new InMemoryRepo([baseDraft]);
    const result = await handler('nope', makeDeps(repo));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const repo = new InMemoryRepo([]);
    const result = await handler(validReq, makeDeps(repo));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DRAFT_NOT_FOUND');
    }
  });

  it('is idempotent on repeated submission with the same key', async () => {
    const repo = new InMemoryRepo([baseDraft]);
    const deps = makeDeps(repo);
    const first = await handler(validReq, deps);
    const second = await handler(validReq, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.data.resultKind).toBe('published');
      expect(second.data.resultKind).toBe('already_published');
      expect(second.data.receiptId).toBe(first.data.receiptId);
      expect(second.data.version).toBe(first.data.version);
    }
    const stored = await repo.findDraft('draft-001');
    expect(stored?.version).toBe(2);
  });

  it('rejects reusing an idempotencyKey for a different draft', async () => {
    const repo = new InMemoryRepo([
      baseDraft,
      { draftId: 'draft-002', locationCode: 'WH-SH-02', status: 'draft', version: 1 },
    ]);
    const deps = makeDeps(repo);
    const first = await handler(validReq, deps);
    expect(first.ok).toBe(true);
    const conflict = await handler({ ...validReq, draftId: 'draft-002' }, deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('rejects publishing an archived draft', async () => {
    const repo = new InMemoryRepo([{ ...baseDraft, status: 'archived' }]);
    const result = await publishDraft(validReq, makeDeps(repo));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DRAFT_NOT_PUBLISHABLE');
    }
  });
});
