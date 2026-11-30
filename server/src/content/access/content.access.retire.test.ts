import { describe, expect, it } from 'vitest';
import {
  InMemoryIdempotencyStore,
  InMemoryRetireRepo,
  createRetireHandler,
  type ContentRecord,
  type RetireDeps,
} from './content.access.retire.handler.js';

function buildDeps(seed: ContentRecord[] = []): RetireDeps {
  let counter = 0;
  return {
    repo: new InMemoryRetireRepo(seed),
    idempotency: new InMemoryIdempotencyStore(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  };
}

const publishedContent: ContentRecord = { contentId: 'c-1', status: 'published' };

const validRequest = {
  contentId: 'c-1',
  idempotencyKey: 'idem-1',
  operatorId: 'op-1',
  reason: 'policy violation',
};

describe('content.access.retire handler', () => {
  it('retires a published content on the happy path', async () => {
    const deps = buildDeps([publishedContent]);
    const handler = createRetireHandler(deps);

    const resp = await handler(validRequest);

    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    expect(resp.data.resultKind).toBe('retired');
    expect(resp.data.contentId).toBe('c-1');
    expect(resp.data.idempotencyKey).toBe('idem-1');
    expect(resp.data.retiredAt).toBe('2024-01-01T00:00:00.000Z');
    expect(resp.data.receiptId).toBe('receipt-1');

    const record = await deps.repo.findById('c-1');
    expect(record?.status).toBe('retired');
  });

  it('rejects invalid arguments', async () => {
    const handler = createRetireHandler(buildDeps([publishedContent]));

    const missingContentId = await handler({ idempotencyKey: 'idem-1', operatorId: 'op-1' });
    expect(missingContentId.ok).toBe(false);
    if (!missingContentId.ok) {
      expect(missingContentId.code).toBe('INVALID_ARGUMENT');
    }

    const missingKey = await handler({ contentId: 'c-1', operatorId: 'op-1' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.code).toBe('INVALID_ARGUMENT');
    }

    const badReason = await handler({ ...validRequest, reason: 42 });
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) {
      expect(badReason.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = buildDeps([publishedContent]);
    const handler = createRetireHandler(deps);

    const first = await handler(validRequest);
    const second = await handler(validRequest);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);
    expect(second.data.receiptId).toBe('receipt-1');
  });

  it('returns already_retired when content was retired previously', async () => {
    const handler = createRetireHandler(
      buildDeps([{ contentId: 'c-2', status: 'retired', retiredAt: '2023-12-31T00:00:00.000Z' }]),
    );

    const resp = await handler({ contentId: 'c-2', idempotencyKey: 'idem-2', operatorId: 'op-1' });

    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    expect(resp.data.resultKind).toBe('already_retired');
    expect(resp.data.retiredAt).toBe('2023-12-31T00:00:00.000Z');
  });

  it('returns CONTENT_NOT_FOUND for unknown content', async () => {
    const handler = createRetireHandler(buildDeps([]));

    const resp = await handler({ contentId: 'missing', idempotencyKey: 'idem-3', operatorId: 'op-1' });

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.code).toBe('CONTENT_NOT_FOUND');
    }
  });

  it('rejects reuse of an idempotency key for a different content', async () => {
    const deps = buildDeps([
      publishedContent,
      { contentId: 'c-9', status: 'published' },
    ]);
    const handler = createRetireHandler(deps);

    const first = await handler(validRequest);
    expect(first.ok).toBe(true);

    const conflict = await handler({ contentId: 'c-9', idempotencyKey: 'idem-1', operatorId: 'op-1' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
