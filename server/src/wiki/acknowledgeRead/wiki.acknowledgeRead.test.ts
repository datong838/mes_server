import { describe, expect, it } from 'vitest';

import {
  InMemoryWikiAcknowledgeReadRepo,
  WikiAcknowledgeReadService,
  WikiError,
  createWikiAcknowledgeReadHandler,
  handleWikiAcknowledgeRead,
  validateAcknowledgeReadRequest,
} from './wiki.acknowledgeRead.handler.js';

function makeRepo(): InMemoryWikiAcknowledgeReadRepo {
  const repo = new InMemoryWikiAcknowledgeReadRepo();
  repo.seedPage({ id: 'page-1', tenantId: 'tenant-1' });
  return repo;
}

function makeService(repo: InMemoryWikiAcknowledgeReadRepo): WikiAcknowledgeReadService {
  let counter = 0;
  return new WikiAcknowledgeReadService(repo, {
    newId: () => `ack-${++counter}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  });
}

describe('wiki.acknowledgeRead handler', () => {
  it('acknowledges a read on the happy path', async () => {
    const repo = makeRepo();
    const service = makeService(repo);

    const result = await handleWikiAcknowledgeRead(
      { tenantId: 'tenant-1', pageId: 'page-1', userId: 'user-1' },
      service,
    );

    expect(result.ackId).toBe('ack-1');
    expect(result.tenantId).toBe('tenant-1');
    expect(result.pageId).toBe('page-1');
    expect(result.userId).toBe('user-1');
    expect(result.readAt).toBe('2024-01-01T00:00:00.000Z');
    expect(result.idempotent).toBe(false);
  });

  it('rejects invalid input with INVALID_INPUT', async () => {
    const service = makeService(makeRepo());

    await expect(handleWikiAcknowledgeRead(null, service)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      handleWikiAcknowledgeRead({ tenantId: 'tenant-1', pageId: '', userId: 'user-1' }, service),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      handleWikiAcknowledgeRead(
        { tenantId: 'tenant-1', pageId: 'page-1', userId: 'user-1', requestId: 42 },
        service,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('is idempotent on repeated submissions', async () => {
    const repo = makeRepo();
    const service = makeService(repo);
    const payload = {
      tenantId: 'tenant-1',
      pageId: 'page-1',
      userId: 'user-1',
      requestId: 'req-1',
    };

    const first = await handleWikiAcknowledgeRead(payload, service);
    const second = await handleWikiAcknowledgeRead(payload, service);

    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);
    expect(second.ackId).toBe(first.ackId);
    expect(second.readAt).toBe(first.readAt);
  });

  it('returns PAGE_NOT_FOUND for unknown page', async () => {
    const service = makeService(makeRepo());

    await expect(
      handleWikiAcknowledgeRead(
        { tenantId: 'tenant-1', pageId: 'missing', userId: 'user-1' },
        service,
      ),
    ).rejects.toBeInstanceOf(WikiError);
  });

  it('validates request payloads directly', () => {
    const parsed = validateAcknowledgeReadRequest({
      tenantId: 'tenant-1',
      pageId: 'page-1',
      userId: 'user-1',
    });
    expect(parsed).toEqual({ tenantId: 'tenant-1', pageId: 'page-1', userId: 'user-1' });

    expect(() => validateAcknowledgeReadRequest('nope')).toThrow(WikiError);
  });

  it('exposes a factory handler bound to a repo', async () => {
    const handler = createWikiAcknowledgeReadHandler(makeRepo());
    const result = await handler({ tenantId: 'tenant-1', pageId: 'page-1', userId: 'user-2' });
    expect(result.userId).toBe('user-2');
    expect(result.idempotent).toBe(false);
  });
});
