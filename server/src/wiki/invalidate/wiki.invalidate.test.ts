import { describe, expect, it } from 'vitest';
import {
  createWikiInvalidateHandler,
  invalidateWiki,
  isWikiInvalidateError,
  type WikiInvalidateRepo,
  type WikiRecord,
} from './wiki.invalidate.handler.js';

function makeRepo(initial: WikiRecord[]): WikiInvalidateRepo {
  const store = new Map<string, WikiRecord>();
  for (const r of initial) {
    store.set(r.wikiId, { ...r });
  }
  return {
    async findById(wikiId: string): Promise<WikiRecord | null> {
      const found = store.get(wikiId);
      return found ? { ...found } : null;
    },
    async markInvalidated(wikiId: string, invalidatedAt: string): Promise<void> {
      const found = store.get(wikiId);
      if (!found) {
        throw new Error(`missing wiki ${wikiId}`);
      }
      found.invalidated = true;
      found.invalidatedAt = invalidatedAt;
    },
  };
}

const fixedNow = () => new Date('2024-01-01T00:00:00.000Z');
const fixedId = () => 'req-fixed-1';

describe('wiki.invalidate', () => {
  it('invalidates an existing wiki (happy path)', async () => {
    const repo = makeRepo([
      { wikiId: 'w1', invalidated: false, invalidatedAt: null },
    ]);
    const result = await invalidateWiki({ repo, now: fixedNow, newId: fixedId }, { wikiId: 'w1' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.wikiId).toBe('w1');
      expect(result.value.invalidated).toBe(true);
      expect(result.value.invalidatedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(result.value.requestId).toBe('req-fixed-1');
    }
    const after = await repo.findById('w1');
    expect(after?.invalidated).toBe(true);
  });

  it('rejects invalid arguments', async () => {
    const repo = makeRepo([]);
    const handler = createWikiInvalidateHandler({ repo });
    const bad1 = await handler(null);
    expect(bad1.ok).toBe(false);
    if (!bad1.ok) {
      expect(bad1.error.code).toBe('INVALID_ARGUMENT');
    }
    const bad2 = await handler({ wikiId: '' });
    expect(bad2.ok).toBe(false);
    if (!bad2.ok) {
      expect(bad2.error.code).toBe('INVALID_ARGUMENT');
    }
    const bad3 = await handler({ wikiId: 'w1', reason: 42 });
    expect(bad3.ok).toBe(false);
    if (!bad3.ok) {
      expect(bad3.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent-safe: repeated submission reports ALREADY_INVALIDATED', async () => {
    const repo = makeRepo([
      { wikiId: 'w2', invalidated: false, invalidatedAt: null },
    ]);
    const deps = { repo, now: fixedNow, newId: fixedId };
    const first = await invalidateWiki(deps, { wikiId: 'w2' });
    expect(first.ok).toBe(true);
    const second = await invalidateWiki(deps, { wikiId: 'w2' });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('ALREADY_INVALIDATED');
      expect(isWikiInvalidateError(second.error)).toBe(true);
    }
  });

  it('returns WIKI_NOT_FOUND for unknown wiki', async () => {
    const repo = makeRepo([]);
    const result = await invalidateWiki({ repo }, { wikiId: 'missing' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('WIKI_NOT_FOUND');
    }
  });
});
