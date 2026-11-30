import { describe, expect, it } from 'vitest';
import {
  createIngestSourceHandler,
  type IngestSourceRecord,
  type IngestSourceRepo,
} from './wiki.ingestSource.handler.js';

function createMemoryRepo(): IngestSourceRepo & { rows: IngestSourceRecord[] } {
  const rows: IngestSourceRecord[] = [];
  return {
    rows,
    async findBySourceId(sourceId: string): Promise<IngestSourceRecord | null> {
      return rows.find((r) => r.sourceId === sourceId) ?? null;
    },
    async insert(record: IngestSourceRecord): Promise<void> {
      rows.push(record);
    },
  };
}

function fixedDeps() {
  const repo = createMemoryRepo();
  let counter = 0;
  const handler = createIngestSourceHandler({
    repo,
    newId: () => `doc-${++counter}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
  return { repo, handler };
}

describe('wiki.ingestSource handler', () => {
  it('ingests a valid source and returns result', async () => {
    const { repo, handler } = fixedDeps();
    const res = await handler({
      sourceId: 'src-1',
      title: 'Hello Wiki',
      content: 'a'.repeat(2500),
      tags: ['alpha', 'alpha', ' beta '],
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.documentId).toBe('doc-1');
      expect(res.data.sourceId).toBe('src-1');
      expect(res.data.title).toBe('Hello Wiki');
      expect(res.data.version).toBe(1);
      expect(res.data.chunkCount).toBe(3);
      expect(res.data.status).toBe('ingested');
      expect(res.data.ingestedAt).toBe('2024-01-01T00:00:00.000Z');
    }
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]?.tags).toEqual(['alpha', 'beta']);
    expect(repo.rows[0]?.mimeType).toBe('text/plain');
    expect(repo.rows[0]?.actorId).toBe('system');
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const { repo, handler } = fixedDeps();

    const missingTitle = await handler({ sourceId: 'src-2', content: 'x' });
    expect(missingTitle.ok).toBe(false);
    if (!missingTitle.ok) {
      expect(missingTitle.error.code).toBe('INVALID_INPUT');
    }

    const badTags = await handler({
      sourceId: 'src-3',
      title: 't',
      content: 'x',
      tags: [1, 2],
    });
    expect(badTags.ok).toBe(false);
    if (!badTags.ok) {
      expect(badTags.error.code).toBe('INVALID_INPUT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_INPUT');
    }

    expect(repo.rows).toHaveLength(0);
  });

  it('is idempotent-safe: duplicate sourceId returns DUPLICATE_SOURCE', async () => {
    const { repo, handler } = fixedDeps();
    const payload = { sourceId: 'src-dup', title: 'Dup', content: 'body' };

    const first = await handler(payload);
    expect(first.ok).toBe(true);

    const second = await handler(payload);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('DUPLICATE_SOURCE');
      expect(second.error.details?.documentId).toBe('doc-1');
    }
    expect(repo.rows).toHaveLength(1);
  });

  it('wraps repo failures as REPO_FAILURE', async () => {
    const handler = createIngestSourceHandler({
      repo: {
        async findBySourceId(): Promise<IngestSourceRecord | null> {
          return null;
        },
        async insert(): Promise<void> {
          throw new Error('db down');
        },
      },
      newId: () => 'doc-x',
      now: () => new Date('2024-01-01T00:00:00.000Z'),
    });

    const res = await handler({ sourceId: 's', title: 't', content: 'c' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('REPO_FAILURE');
      expect(res.error.message).toBe('db down');
    }
  });
});
