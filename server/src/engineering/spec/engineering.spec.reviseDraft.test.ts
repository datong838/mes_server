import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type DraftRecord,
  type HandlerError,
  type HandlerSuccess,
} from './engineering.spec.reviseDraft.handler.js';

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 3,
    spec: { title: 'Old title', owner: 'alice', tags: ['a'] },
  };
}

function makeHandler() {
  return createReviseDraftHandler(createInMemoryDeps({ drafts: [seedDraft()] }));
}

function expectSuccess(result: ReturnType<ReturnType<typeof makeHandler>>): HandlerSuccess {
  if (!result.ok) {
    throw new Error(`expected success but got error ${result.code}: ${result.message}`);
  }
  return result;
}

function expectError(result: ReturnType<ReturnType<typeof makeHandler>>, code: string): HandlerError {
  if (result.ok) {
    throw new Error('expected error but got success');
  }
  expect(result.code).toBe(code);
  return result;
}

describe('engineering.spec.reviseDraft handler', () => {
  it('revises a draft on the happy path and bumps revision', () => {
    const handler = makeHandler();
    const result = expectSuccess(
      handler({
        draftId: 'draft-1',
        baseRevision: 3,
        patch: { title: 'New title', tags: ['a', 'b'] },
        idempotencyKey: 'idem-happy',
        actor: 'bob',
      }),
    );
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.draftId).toBe('draft-1');
    expect(result.data.revision).toBe(4);
    expect(result.data.spec['title']).toBe('New title');
    expect(result.data.spec['tags']).toEqual(['a', 'b']);
    expect(result.data.spec['owner']).toBe('alice');
    expect(result.data.idempotencyKey).toBe('idem-happy');
    expect(result.data.receiptId.length).toBeGreaterThan(0);
  });

  it('reports unchanged when patch does not alter the spec', () => {
    const handler = makeHandler();
    const result = expectSuccess(
      handler({ draftId: 'draft-1', baseRevision: 3, patch: { title: 'Old title' } }),
    );
    expect(result.data.resultKind).toBe('unchanged');
    expect(result.data.revision).toBe(3);
  });

  it('rejects invalid arguments', () => {
    const handler = makeHandler();
    expectError(handler(null), 'INVALID_ARGUMENT');
    expectError(handler({ draftId: '', baseRevision: 3, patch: { a: 1 } }), 'INVALID_ARGUMENT');
    expectError(handler({ draftId: 'draft-1', baseRevision: -1, patch: { a: 1 } }), 'INVALID_ARGUMENT');
    expectError(handler({ draftId: 'draft-1', baseRevision: 3, patch: {} }), 'INVALID_ARGUMENT');
    expectError(handler({ draftId: 'draft-1', baseRevision: 3, patch: [1, 2] }), 'INVALID_ARGUMENT');
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', () => {
    const handler = makeHandler();
    expectError(handler({ draftId: 'missing', baseRevision: 0, patch: { a: 1 } }), 'DRAFT_NOT_FOUND');
  });

  it('returns REVISION_CONFLICT when baseRevision is stale', () => {
    const handler = makeHandler();
    expectError(handler({ draftId: 'draft-1', baseRevision: 2, patch: { a: 1 } }), 'REVISION_CONFLICT');
  });

  it('is idempotent for repeated submissions with the same key', () => {
    const handler = makeHandler();
    const req = {
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { title: 'Idempotent title' },
      idempotencyKey: 'idem-repeat',
    };
    const first = expectSuccess(handler(req));
    const second = expectSuccess(handler(req));
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.revision).toBe(first.data.revision);
    expect(second.data.spec).toEqual(first.data.spec);
  });

  it('rejects idempotency key reuse with a different payload', () => {
    const handler = makeHandler();
    expectSuccess(
      handler({ draftId: 'draft-1', baseRevision: 3, patch: { title: 'A' }, idempotencyKey: 'idem-conflict' }),
    );
    expectError(
      handler({ draftId: 'draft-1', baseRevision: 3, patch: { title: 'B' }, idempotencyKey: 'idem-conflict' }),
      'IDEMPOTENCY_CONFLICT',
    );
  });
});
