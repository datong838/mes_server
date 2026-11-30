import { describe, expect, it, beforeEach } from 'vitest';
import {
  createReviseNativeDraftHandler,
  type DraftRepo,
  type HandlerDeps,
  type IdempotencyStore,
  type NativeDraftRecord,
  type ReviseNativeDraftResponse,
} from './rule.qualityExemptionScope.reviseNativeDraft.handler.js';

class InMemoryDraftRepo implements DraftRepo {
  private store = new Map<string, NativeDraftRecord>();
  seed(record: NativeDraftRecord): void {
    this.store.set(record.draftId, { ...record });
  }
  async get(draftId: string): Promise<NativeDraftRecord | undefined> {
    const found = this.store.get(draftId);
    return found ? { ...found } : undefined;
  }
  async save(record: NativeDraftRecord): Promise<void> {
    this.store.set(record.draftId, { ...record });
  }
}

class InMemoryIdempotencyStore implements IdempotencyStore {
  private store = new Map<string, { fingerprint: string; response: ReviseNativeDraftResponse }>();
  async get(key: string) {
    return this.store.get(key);
  }
  async put(key: string, entry: { fingerprint: string; response: ReviseNativeDraftResponse }) {
    this.store.set(key, entry);
  }
}

function makeDeps(): { deps: HandlerDeps; repo: InMemoryDraftRepo } {
  const repo = new InMemoryDraftRepo();
  let seq = 0;
  const deps: HandlerDeps = {
    draftRepo: repo,
    idempotencyStore: new InMemoryIdempotencyStore(),
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: () => `receipt-${++seq}`,
  };
  return { deps, repo };
}

const baseDraft: NativeDraftRecord = {
  draftId: 'draft-0001',
  revision: 1,
  scopeCode: 'QE-SCOPE-1',
  scopeName: 'Initial Scope',
  exemptionReason: 'initial reason',
  enabled: true,
  updatedAt: '2023-12-31T00:00:00.000Z',
};

const validRequest = {
  draftId: 'draft-0001',
  expectedRevision: 1,
  idempotencyKey: 'idem-key-0001',
  patch: { scopeName: 'Revised Scope', enabled: false },
  operatorId: 'user-42',
};

describe('rule.qualityExemptionScope.reviseNativeDraft', () => {
  let deps: HandlerDeps;
  let repo: InMemoryDraftRepo;

  beforeEach(() => {
    const made = makeDeps();
    deps = made.deps;
    repo = made.repo;
    repo.seed(baseDraft);
  });

  it('revises an existing draft (happy path)', async () => {
    const handler = createReviseNativeDraftHandler(deps);
    const result = await handler(validRequest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('REVISED');
    expect(result.value.draftId).toBe('draft-0001');
    expect(result.value.revision).toBe(2);
    expect(result.value.idempotencyKey).toBe('idem-key-0001');
    expect(result.value.receiptId).toBe('receipt-1');

    const stored = await repo.get('draft-0001');
    expect(stored?.scopeName).toBe('Revised Scope');
    expect(stored?.enabled).toBe(false);
    expect(stored?.revision).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const handler = createReviseNativeDraftHandler(deps);

    const badDraftId = await handler({ ...validRequest, draftId: '!!' });
    expect(badDraftId.ok).toBe(false);
    if (!badDraftId.ok) expect(badDraftId.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler({ ...validRequest, expectedRevision: -1 });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler({ ...validRequest, patch: {} });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');

    const badEnabled = await handler({ ...validRequest, patch: { enabled: 'yes' } });
    expect(badEnabled.ok).toBe(false);
    if (!badEnabled.ok) expect(badEnabled.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with same key and payload', async () => {
    const handler = createReviseNativeDraftHandler(deps);
    const first = await handler(validRequest);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.resultKind).toBe('IDEMPOTENT_REPLAY');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.revision).toBe(first.value.revision);

    const stored = await repo.get('draft-0001');
    expect(stored?.revision).toBe(2);
  });

  it('returns NOT_FOUND for missing draft and CONFLICT for stale revision', async () => {
    const handler = createReviseNativeDraftHandler(deps);

    const missing = await handler({ ...validRequest, draftId: 'draft-9999' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');

    const stale = await handler({ ...validRequest, expectedRevision: 5 });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('CONFLICT');
  });
});
