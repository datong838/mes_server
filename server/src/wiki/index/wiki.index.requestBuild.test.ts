import { describe, it, expect } from 'vitest';
import {
  requestBuild,
  type RequestBuildResult,
  type RequestBuildDeps,
} from './wiki.index.requestBuild.handler.js';

function makeDeps(): { deps: RequestBuildDeps; store: Map<string, RequestBuildResult> } {
  const store = new Map<string, RequestBuildResult>();
  let counter = 0;
  const deps: RequestBuildDeps = {
    newId: () => `id-${++counter}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    saveBuild: async (r) => {
      store.set(r.requestId, r);
    },
    findByIdempotencyKey: async (key) => store.get(key) ?? null,
  };
  return { deps, store };
}

describe('wiki.index.requestBuild', () => {
  it('builds a queued request on the happy path', async () => {
    const { deps } = makeDeps();
    const res = await requestBuild(
      {
        pageId: 'page-1',
        title: 'Hello',
        content: 'body',
        requestedBy: 'user-1',
        requestId: 'req-1',
      },
      deps,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.pageId).toBe('page-1');
      expect(res.data.title).toBe('Hello');
      expect(res.data.status).toBe('queued');
      expect(res.data.requestId).toBe('req-1');
      expect(res.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });

  it('rejects invalid input with an error code', async () => {
    const { deps } = makeDeps();
    const res = await requestBuild({ pageId: '', title: 'x', content: 'y', requestedBy: 'u' }, deps);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('INVALID_PAGE_ID');
    }
  });

  it('is idempotent for repeated requestId', async () => {
    const { deps, store } = makeDeps();
    const payload = {
      pageId: 'page-2',
      title: 'Dup',
      content: 'c',
      requestedBy: 'user-2',
      requestId: 'req-dup',
    };
    const first = await requestBuild(payload, deps);
    const second = await requestBuild(payload, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.buildId).toBe(first.data.buildId);
    }
    expect(store.size).toBe(1);
  });
});
