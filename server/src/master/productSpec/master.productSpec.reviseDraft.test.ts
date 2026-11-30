import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  isHandlerError,
  type DraftRecord,
  type HandlerResult,
  type ReviseDraftRequest,
} from './master.productSpec.reviseDraft.handler.js';

function seedDraft(deps: ReturnType<typeof createInMemoryDeps>, overrides?: Partial<DraftRecord>): DraftRecord {
  const draft: DraftRecord = {
    productSpecId: 'ps-1',
    draftId: 'draft-1',
    version: 3,
    title: 'Original title',
    description: 'Original description',
    attributes: { color: 'red', weight: 10 },
    ...overrides,
  };
  deps.store.drafts.set(`${draft.productSpecId}::${draft.draftId}`, draft);
  return draft;
}

function expectSuccess(result: HandlerResult) {
  if (isHandlerError(result)) {
    throw new Error(`expected success but got error ${result.code}: ${result.message}`);
  }
  return result.data;
}

function expectError(result: HandlerResult) {
  if (!isHandlerError(result)) {
    throw new Error('expected error but got success');
  }
  return result;
}

function baseRequest(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  return {
    productSpecId: 'ps-1',
    draftId: 'draft-1',
    expectedVersion: 3,
    patch: { title: 'Revised title' },
    ...overrides,
  };
}

describe('master.productSpec.reviseDraft', () => {
  it('revises a draft on the happy path and bumps version', async () => {
    const deps = createInMemoryDeps();
    seedDraft(deps);
    let counter = 0;
    const handler = createReviseDraftHandler({ ...deps, newId: () => `receipt-${++counter}` });

    const data = expectSuccess(await handler(baseRequest()));
    expect(data.resultKind).toBe('revised');
    expect(data.version).toBe(4);
    expect(data.receiptId).toBe('receipt-1');
    expect(data.productSpecId).toBe('ps-1');
    expect(data.draftId).toBe('draft-1');

    const stored = deps.store.drafts.get('ps-1::draft-1');
    expect(stored?.title).toBe('Revised title');
    expect(stored?.version).toBe(4);
    expect(stored?.description).toBe('Original description');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = createInMemoryDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const missingId = expectError(await handler({ draftId: 'draft-1', expectedVersion: 3, patch: {} }));
    expect(missingId.code).toBe('INVALID_ARGUMENT');

    const badVersion = expectError(await handler(baseRequest({ expectedVersion: 0 })));
    expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const badPatch = expectError(
      await handler({ ...baseRequest(), patch: { attributes: { color: { nested: true } } } }),
    );
    expect(badPatch.code).toBe('INVALID_ARGUMENT');

    const notObject = expectError(await handler('not-an-object'));
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const deps = createInMemoryDeps();
    seedDraft(deps);
    let counter = 0;
    const handler = createReviseDraftHandler({ ...deps, newId: () => `receipt-${++counter}` });

    const req = baseRequest({ idempotencyKey: 'idem-1' });
    const first = expectSuccess(await handler(req));
    const second = expectSuccess(await handler(req));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);
    expect(second.resultKind).toBe('revised');
    expect(counter).toBe(1);
    expect(deps.store.drafts.get('ps-1::draft-1')?.version).toBe(4);
  });

  it('reports VERSION_CONFLICT when expectedVersion is stale', async () => {
    const deps = createInMemoryDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const result = expectError(await handler(baseRequest({ expectedVersion: 2 })));
    expect(result.code).toBe('VERSION_CONFLICT');
  });

  it('reports NOT_FOUND for unknown draft', async () => {
    const deps = createInMemoryDeps();
    const handler = createReviseDraftHandler(deps);

    const result = expectError(await handler(baseRequest()));
    expect(result.code).toBe('NOT_FOUND');
  });
});
