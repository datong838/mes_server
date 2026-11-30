import { describe, expect, it } from 'vitest';
import {
  createInMemoryReviseDraftRepo,
  createReviseDraftHandler,
  type ItemDraftRecord,
  type ReviseDraftResponse,
} from './master.item.reviseDraft.handler.js';

function seedDraft(): ItemDraftRecord {
  return {
    itemId: 'item-1',
    draftVersion: 3,
    fields: { name: 'Widget', price: 100, status: 'draft' },
  };
}

function makeHandler(seed: ItemDraftRecord[] = [seedDraft()]) {
  let counter = 0;
  const repo = createInMemoryReviseDraftRepo(seed);
  const handler = createReviseDraftHandler({
    repo,
    newId: () => `id-${++counter}`,
  });
  return { handler, repo };
}

describe('master.item.reviseDraft handler', () => {
  it('revises draft fields and bumps version on normal path', async () => {
    const { handler, repo } = makeHandler();
    const result = await handler({
      itemId: 'item-1',
      draftVersion: 3,
      patch: { name: 'Widget Pro', price: 120 },
      idempotencyKey: 'key-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.draftVersion).toBe(4);
    expect(result.data.revisedFields.sort()).toEqual(['name', 'price']);
    expect(result.data.idempotencyKey).toBe('key-1');
    expect(result.data.receiptId).toBeTruthy();

    const stored = await repo.findDraft('item-1');
    expect(stored).not.toBeNull();
    expect(stored?.draftVersion).toBe(4);
    expect(stored?.fields['name']).toBe('Widget Pro');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();
    const missingItem = await handler({ draftVersion: 3, patch: { name: 'x' } });
    expect(missingItem.ok).toBe(false);
    if (!missingItem.ok) {
      expect(missingItem.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({ itemId: 'item-1', draftVersion: 0, patch: { name: 'x' } });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const emptyPatch = await handler({ itemId: 'item-1', draftVersion: 3, patch: {} });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) {
      expect(emptyPatch.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', async () => {
    const { handler, repo } = makeHandler();
    const payload = {
      itemId: 'item-1',
      draftVersion: 3,
      patch: { name: 'Widget Pro' },
      idempotencyKey: 'key-dup',
    };
    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.data).toEqual(first.data);
    expect(second.data.receiptId).toBe(first.data.receiptId);

    const stored = await repo.findDraft('item-1');
    expect(stored?.draftVersion).toBe(4);
  });

  it('reports VERSION_CONFLICT when draftVersion is stale', async () => {
    const { handler } = makeHandler();
    const result = await handler({
      itemId: 'item-1',
      draftVersion: 2,
      patch: { name: 'x' },
      idempotencyKey: 'key-stale',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('VERSION_CONFLICT');
    }
  });

  it('returns unchanged when patch matches existing fields', async () => {
    const { handler } = makeHandler();
    const result = await handler({
      itemId: 'item-1',
      draftVersion: 3,
      patch: { name: 'Widget' },
      idempotencyKey: 'key-same',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const data: ReviseDraftResponse = result.data;
    expect(data.resultKind).toBe('unchanged');
    expect(data.draftVersion).toBe(3);
    expect(data.revisedFields).toEqual([]);
  });
});
