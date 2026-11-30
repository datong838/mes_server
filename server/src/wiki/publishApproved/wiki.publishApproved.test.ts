import { describe, it, expect, beforeEach } from 'vitest';
import {
  createPublishApprovedHandler,
  isPublishApprovedError,
  type HandlerDeps,
  type PublishRecord,
  type WikiPageRecord,
  type WikiPublishRepo,
} from './wiki.publishApproved.handler.js';

class InMemoryRepo implements WikiPublishRepo {
  pages = new Map<string, WikiPageRecord>();
  publishes: PublishRecord[] = [];

  async findPage(pageId: string): Promise<WikiPageRecord | null> {
    return this.pages.get(pageId) ?? null;
  }

  async findPublishByPageVersion(pageId: string, version: number): Promise<PublishRecord | null> {
    return this.publishes.find((p) => p.pageId === pageId && p.version === version) ?? null;
  }

  async markPublished(pageId: string, version: number, publishedBy: string, publishedAt: string): Promise<void> {
    const page = this.pages.get(pageId);
    if (page === undefined) {
      throw new Error(`page ${pageId} missing`);
    }
    this.pages.set(pageId, { ...page, version, status: 'published', approvedBy: publishedBy });
    void publishedAt;
  }

  async insertPublish(record: PublishRecord): Promise<void> {
    this.publishes.push(record);
  }
}

function makeDeps(repo: WikiPublishRepo): HandlerDeps {
  let seq = 0;
  return {
    repo,
    newId: () => `pub-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

describe('wiki.publishApproved handler', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
    repo.pages.set('page-1', {
      pageId: 'page-1',
      version: 3,
      status: 'approved',
      approvedBy: 'alice',
    });
  });

  it('publishes an approved page (normal path)', async () => {
    const handler = createPublishApprovedHandler(makeDeps(repo));
    const res = await handler({ pageId: 'page-1', approvedBy: 'alice', version: 3 });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.status).toBe('published');
      expect(res.data.pageId).toBe('page-1');
      expect(res.data.version).toBe(3);
      expect(res.data.publishedBy).toBe('alice');
      expect(res.data.publishId).toBe('pub-1');
      expect(res.data.publishedAt).toBe('2024-01-01T00:00:00.000Z');
    }
    expect(repo.publishes).toHaveLength(1);
    expect(repo.pages.get('page-1')?.status).toBe('published');
  });

  it('rejects invalid input', async () => {
    const handler = createPublishApprovedHandler(makeDeps(repo));

    const missing = await handler({ approvedBy: 'alice', version: 3 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_INPUT');
    }

    const badVersion = await handler({ pageId: 'page-1', approvedBy: 'alice', version: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_INPUT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(isPublishApprovedError(notObject.error)).toBe(true);
    }
  });

  it('is idempotent on duplicate publish requests', async () => {
    const handler = createPublishApprovedHandler(makeDeps(repo));
    const first = await handler({ pageId: 'page-1', approvedBy: 'alice', version: 3 });
    const second = await handler({ pageId: 'page-1', approvedBy: 'alice', version: 3 });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.publishId).toBe(first.data.publishId);
      expect(second.data.publishedAt).toBe(first.data.publishedAt);
    }
    expect(repo.publishes).toHaveLength(1);
  });

  it('reports version conflict and missing page', async () => {
    const handler = createPublishApprovedHandler(makeDeps(repo));

    const conflict = await handler({ pageId: 'page-1', approvedBy: 'alice', version: 2 });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
    }

    const missing = await handler({ pageId: 'page-x', approvedBy: 'alice', version: 1 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('PAGE_NOT_FOUND');
    }
  });
});
