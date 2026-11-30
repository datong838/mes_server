import { describe, expect, it } from 'vitest';
import {
  publishRevision,
  validateRequest,
  type DocumentRepo,
  type DocumentRevisionRecord,
  type IdempotencyRecord,
  type IdempotencyRepo,
  type PublishRevisionDeps,
} from './document.publishRevision.handler.js';

function createInMemoryDeps(): PublishRevisionDeps & {
  revisions: Map<string, DocumentRevisionRecord>;
  idempotency: Map<string, IdempotencyRecord>;
} {
  const revisions = new Map<string, DocumentRevisionRecord>();
  const idempotency = new Map<string, IdempotencyRecord>();
  const keyOf = (documentId: string, revisionId: string): string => `${documentId}::${revisionId}`;

  const documentRepo: DocumentRepo = {
    async findRevision(documentId, revisionId) {
      return revisions.get(keyOf(documentId, revisionId)) ?? null;
    },
    async markPublished(documentId, revisionId, publishedBy, publishedAt) {
      const current = revisions.get(keyOf(documentId, revisionId));
      if (current === undefined) {
        throw new Error('revision disappeared');
      }
      const updated: DocumentRevisionRecord = {
        ...current,
        published: true,
        publishedAt,
        publishedBy,
      };
      revisions.set(keyOf(documentId, revisionId), updated);
      return updated;
    },
  };

  const idempotencyRepo: IdempotencyRepo = {
    async get(key) {
      return idempotency.get(key) ?? null;
    },
    async put(record) {
      idempotency.set(record.key, record);
    },
  };

  return {
    documentRepo,
    idempotencyRepo,
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    revisions,
    idempotency,
  };
}

function seedRevision(
  deps: ReturnType<typeof createInMemoryDeps>,
  overrides: Partial<DocumentRevisionRecord> = {},
): DocumentRevisionRecord {
  const record: DocumentRevisionRecord = {
    documentId: 'doc-1',
    revisionId: 'rev-1',
    revisionVersion: 3,
    published: false,
    publishedAt: null,
    publishedBy: null,
    ...overrides,
  };
  deps.revisions.set(`${record.documentId}::${record.revisionId}`, record);
  return record;
}

describe('document.publishRevision', () => {
  it('publishes an unpublished revision (happy path)', async () => {
    const deps = createInMemoryDeps();
    seedRevision(deps);

    const result = await publishRevision(
      { documentId: 'doc-1', revisionId: 'rev-1', publishedBy: 'alice', comment: 'ready' },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('published');
    expect(result.value.documentId).toBe('doc-1');
    expect(result.value.revisionId).toBe('rev-1');
    expect(result.value.publishedBy).toBe('alice');
    expect(result.value.publishedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.value.revisionVersion).toBe(3);
    expect(deps.revisions.get('doc-1::rev-1')?.published).toBe(true);
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps();

    const missing = await publishRevision({ revisionId: 'rev-1', publishedBy: 'alice' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const badId = validateRequest({ documentId: 'bad id!', revisionId: 'rev-1', publishedBy: 'alice' });
    expect(badId.ok).toBe(false);

    const badComment = await publishRevision(
      { documentId: 'doc-1', revisionId: 'rev-1', publishedBy: 'alice', comment: 42 },
      deps,
    );
    expect(badComment.ok).toBe(false);
    if (!badComment.ok) {
      expect(badComment.error.code).toBe('INVALID_ARGUMENT');
    }

    const notFound = await publishRevision(
      { documentId: 'doc-x', revisionId: 'rev-x', publishedBy: 'alice' },
      deps,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('REVISION_NOT_FOUND');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = createInMemoryDeps();
    seedRevision(deps);
    const payload = {
      documentId: 'doc-1',
      revisionId: 'rev-1',
      publishedBy: 'alice',
      idempotencyKey: 'idem-1',
    };

    const first = await publishRevision(payload, deps);
    const second = await publishRevision(payload, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toEqual(first.value);
      expect(second.value.status).toBe('published');
    }
    expect(deps.idempotency.size).toBe(1);

    const conflict = await publishRevision({ ...payload, publishedBy: 'bob' }, deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('reports already_published for a revision published without idempotency key', async () => {
    const deps = createInMemoryDeps();
    seedRevision(deps, {
      published: true,
      publishedAt: '2023-12-31T00:00:00.000Z',
      publishedBy: 'carol',
    });

    const result = await publishRevision(
      { documentId: 'doc-1', revisionId: 'rev-1', publishedBy: 'alice' },
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('already_published');
    expect(result.value.publishedBy).toBe('carol');
    expect(result.value.publishedAt).toBe('2023-12-31T00:00:00.000Z');
  });
});
