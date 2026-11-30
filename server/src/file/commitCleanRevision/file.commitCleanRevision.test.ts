import { describe, expect, it } from 'vitest';

import {
  CommitCleanRevisionService,
  InMemoryFileRepo,
  SequentialIdGenerator,
  createCommitCleanRevisionHandler,
  type Clock,
  type CommitCleanRevisionRequest,
  type RevisionRecord,
} from './file.commitCleanRevision.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

const fixedClock: Clock = { now: () => FIXED_NOW };

function makeRepo(): InMemoryFileRepo {
  const repo = new InMemoryFileRepo();
  repo.seedFile({ fileId: 'file_1', ownerId: 'user_1', deleted: false });
  const base: RevisionRecord = {
    revisionId: 'rev_base',
    fileId: 'file_1',
    baseRevisionId: null,
    contentHash: 'basehash',
    sizeBytes: 4,
    authorId: 'user_1',
    createdAt: FIXED_NOW.toISOString(),
  };
  repo.seedRevision(base);
  return repo;
}

function makeHandler(repo: InMemoryFileRepo) {
  const service = new CommitCleanRevisionService(
    repo,
    fixedClock,
    new SequentialIdGenerator('rev'),
  );
  return createCommitCleanRevisionHandler({ service });
}

function validRequest(
  overrides: Partial<CommitCleanRevisionRequest> = {},
): CommitCleanRevisionRequest {
  return {
    fileId: 'file_1',
    baseRevisionId: 'rev_base',
    idempotencyKey: 'idem_1',
    content: 'clean content',
    authorId: 'user_1',
    ...overrides,
  };
}

describe('file.commitCleanRevision', () => {
  it('commits a clean revision on the happy path', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.fileId).toBe('file_1');
    expect(result.value.baseRevisionId).toBe('rev_base');
    expect(result.value.revisionId).toBe('rev_000001');
    expect(result.value.sizeBytes).toBe(Buffer.byteLength('clean content', 'utf8'));
    expect(result.value.contentHash).toHaveLength(64);
    expect(result.value.createdAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await repo.getRevision(result.value.revisionId);
    expect(stored).not.toBeNull();
    expect(stored?.contentHash).toBe(result.value.contentHash);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const missing = await handler({ fileId: 'file_1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('INVALID_ARGUMENT');

    const badContent = await handler(validRequest({ content: 42 as unknown as string }));
    expect(badContent.ok).toBe(false);
    if (!badContent.ok) expect(badContent.code).toBe('INVALID_ARGUMENT');

    const badId = await handler(validRequest({ fileId: 'bad id!' }));
    expect(badId.ok).toBe(false);
    if (!badId.ok) expect(badId.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key and payload', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.revisionId).toBe(first.value.revisionId);
    expect(second.value.contentHash).toBe(first.value.contentHash);
    expect(second.value.idempotentReplay).toBe(true);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler(validRequest({ content: 'different content' }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns FILE_NOT_FOUND and BASE_REVISION_NOT_FOUND for unknown ids', async () => {
    const repo = makeRepo();
    const handler = makeHandler(repo);

    const noFile = await handler(validRequest({ fileId: 'file_missing' }));
    expect(noFile.ok).toBe(false);
    if (!noFile.ok) expect(noFile.code).toBe('FILE_NOT_FOUND');

    const noBase = await handler(validRequest({ baseRevisionId: 'rev_missing' }));
    expect(noBase.ok).toBe(false);
    if (!noBase.ok) expect(noBase.code).toBe('BASE_REVISION_NOT_FOUND');
  });
});
