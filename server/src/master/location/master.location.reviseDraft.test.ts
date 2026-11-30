import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  isHandlerError,
  type LocationDraftRecord,
  type ReviseDraftRequest,
} from './master.location.reviseDraft.handler.js';

function seedDraft(): LocationDraftRecord {
  return {
    draftId: 'draft-1',
    version: 3,
    name: 'Warehouse A',
    description: 'main warehouse',
    latitude: 31.23,
    longitude: 121.47,
    tags: ['cold', 'bulk'],
  };
}

function validRequest(): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    expectedVersion: 3,
    idempotencyKey: 'idem-1',
    patch: { name: 'Warehouse A2', tags: ['cold'] },
  };
}

describe('master.location.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createReviseDraftHandler({ ...deps, newId: () => 'receipt-1' });

    const result = await handler(validRequest());
    expect(isHandlerError(result)).toBe(false);
    if (isHandlerError(result)) return;

    expect(result.ok).toBe(true);
    expect(result.data.receiptId).toBe('receipt-1');
    expect(result.data.idempotencyKey).toBe('idem-1');
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.version).toBe(4);

    const stored = await deps.repo.findById('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.name).toBe('Warehouse A2');
    expect(stored?.tags).toEqual(['cold']);
    expect(stored?.version).toBe(4);
  });

  it('rejects invalid arguments', async () => {
    const handler = createReviseDraftHandler(createInMemoryDeps([seedDraft()]));

    const badDraftId = await handler({ ...validRequest(), draftId: '' });
    expect(isHandlerError(badDraftId)).toBe(true);
    if (isHandlerError(badDraftId)) {
      expect(badDraftId.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({ ...validRequest(), expectedVersion: 0 });
    expect(isHandlerError(badVersion)).toBe(true);
    if (isHandlerError(badVersion)) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const badPatch = await handler({ ...validRequest(), patch: { latitude: 999 } });
    expect(isHandlerError(badPatch)).toBe(true);
    if (isHandlerError(badPatch)) {
      expect(badPatch.code).toBe('INVALID_ARGUMENT');
    }

    const emptyPatch = await handler({ ...validRequest(), patch: {} });
    expect(isHandlerError(emptyPatch)).toBe(true);
    if (isHandlerError(emptyPatch)) {
      expect(emptyPatch.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler(null);
    expect(isHandlerError(notObject)).toBe(true);
    if (isHandlerError(notObject)) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    let counter = 0;
    const handler = createReviseDraftHandler({
      ...deps,
      newId: () => {
        counter += 1;
        return `receipt-${counter}`;
      },
    });

    const first = await handler(validRequest());
    const second = await handler(validRequest());
    expect(isHandlerError(first)).toBe(false);
    expect(isHandlerError(second)).toBe(false);
    if (isHandlerError(first) || isHandlerError(second)) return;

    expect(second.data).toEqual(first.data);
    expect(counter).toBe(1);

    const stored = await deps.repo.findById('draft-1');
    expect(stored?.version).toBe(4);
  });

  it('reports version conflict and not found', async () => {
    const handler = createReviseDraftHandler(createInMemoryDeps([seedDraft()]));

    const conflict = await handler({ ...validRequest(), expectedVersion: 1 });
    expect(isHandlerError(conflict)).toBe(true);
    if (isHandlerError(conflict)) {
      expect(conflict.code).toBe('VERSION_CONFLICT');
    }

    const missing = await handler({ ...validRequest(), draftId: 'draft-x' });
    expect(isHandlerError(missing)).toBe(true);
    if (isHandlerError(missing)) {
      expect(missing.code).toBe('NOT_FOUND');
    }
  });
});
