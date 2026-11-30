import { describe, it, expect, beforeEach } from 'vitest';
import {
  createReviseDraftHandler,
  InMemoryDraftRepo,
  InMemoryIdempotencyStore,
  ERROR_CODES,
  type DraftRepo,
  type IdempotencyStore,
  type ReviseDraftHandler,
} from './rule.credit.reviseDraft.handler.js';

let seq = 0;
const newId = (): string => `id-${++seq}`;
const fixedNow = (): Date => new Date('2024-01-01T00:00:00.000Z');

async function seedDraft(repo: DraftRepo, draftId: string, version: number): Promise<void> {
  await repo.save({
    draftId,
    version,
    payload: { name: 'initial', amount: 100 },
    updatedAt: '2023-12-31T00:00:00.000Z',
  });
}

describe('rule.credit.reviseDraft handler', () => {
  let repo: InMemoryDraftRepo;
  let idempotency: InMemoryIdempotencyStore;
  let handler: ReviseDraftHandler;

  beforeEach(() => {
    seq = 0;
    repo = new InMemoryDraftRepo();
    idempotency = new InMemoryIdempotencyStore();
    handler = createReviseDraftHandler({ repo, idempotency, now: fixedNow, newId });
  });

  it('revises an existing draft on the happy path', async () => {
    await seedDraft(repo, 'draft-1', 1);

    const resp = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'key-1',
      patch: { amount: 250 },
      expectedVersion: 1,
    });

    expect(resp.resultKind).toBe('ok');
    expect(resp.draftId).toBe('draft-1');
    expect(resp.version).toBe(2);
    expect(resp.idempotencyKey).toBe('key-1');
    expect(resp.receiptId).toBeTruthy();

    const stored = await repo.findById('draft-1');
    expect(stored?.version).toBe(2);
    expect(stored?.payload).toEqual({ name: 'initial', amount: 250 });
    expect(stored?.updatedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid request payloads with INVALID_REQUEST', async () => {
    const missingDraft = await handler({ idempotencyKey: 'k', patch: { a: 1 } });
    expect(missingDraft.resultKind).toBe('error');
    expect(missingDraft.errorCode).toBe(ERROR_CODES.INVALID_REQUEST);

    const emptyPatch = await handler({ draftId: 'd', idempotencyKey: 'k', patch: {} });
    expect(emptyPatch.resultKind).toBe('error');
    expect(emptyPatch.errorCode).toBe(ERROR_CODES.INVALID_REQUEST);

    const badVersion = await handler({ draftId: 'd', idempotencyKey: 'k', patch: { a: 1 }, expectedVersion: 0 });
    expect(badVersion.resultKind).toBe('error');
    expect(badVersion.errorCode).toBe(ERROR_CODES.INVALID_REQUEST);

    const notObject = await handler('nope');
    expect(notObject.resultKind).toBe('error');
    expect(notObject.errorCode).toBe(ERROR_CODES.INVALID_REQUEST);
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    await seedDraft(repo, 'draft-2', 1);

    const first = await handler({ draftId: 'draft-2', idempotencyKey: 'dup-key', patch: { amount: 300 } });
    expect(first.resultKind).toBe('ok');
    expect(first.version).toBe(2);

    const second = await handler({ draftId: 'draft-2', idempotencyKey: 'dup-key', patch: { amount: 999 } });
    expect(second).toEqual(first);

    const stored = await repo.findById('draft-2');
    expect(stored?.version).toBe(2);
    expect(stored?.payload).toEqual({ name: 'initial', amount: 300 });
  });

  it('returns DRAFT_NOT_FOUND for unknown drafts', async () => {
    const resp = await handler({ draftId: 'missing', idempotencyKey: 'k-missing', patch: { a: 1 } });
    expect(resp.resultKind).toBe('error');
    expect(resp.errorCode).toBe(ERROR_CODES.DRAFT_NOT_FOUND);
  });

  it('returns VERSION_CONFLICT when expectedVersion mismatches', async () => {
    await seedDraft(repo, 'draft-3', 3);
    const resp = await handler({ draftId: 'draft-3', idempotencyKey: 'k-conflict', patch: { a: 1 }, expectedVersion: 1 });
    expect(resp.resultKind).toBe('error');
    expect(resp.errorCode).toBe(ERROR_CODES.VERSION_CONFLICT);
  });

  it('returns INTERNAL_ERROR when repo throws', async () => {
    const failingRepo: DraftRepo = {
      async findById(): Promise<undefined> {
        throw new Error('db down');
      },
      async save(): Promise<void> {
        throw new Error('db down');
      },
    };
    const store: IdempotencyStore = new InMemoryIdempotencyStore();
    const failingHandler = createReviseDraftHandler({ repo: failingRepo, idempotency: store, now: fixedNow, newId });
    const resp = await failingHandler({ draftId: 'd', idempotencyKey: 'k-err', patch: { a: 1 } });
    expect(resp.resultKind).toBe('error');
    expect(resp.errorCode).toBe(ERROR_CODES.INTERNAL_ERROR);
  });
});
