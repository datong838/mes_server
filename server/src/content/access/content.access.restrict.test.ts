import { describe, expect, it } from 'vitest';
import {
  InMemoryRestrictRepo,
  createRestrictHandler,
  type ContentRecord,
} from './content.access.restrict.handler.js';

function seed(): ContentRecord[] {
  return [
    { contentId: 'c-1', restricted: false, updatedAt: '2024-01-01T00:00:00.000Z' },
    { contentId: 'c-2', restricted: false, updatedAt: '2024-01-01T00:00:00.000Z' },
  ];
}

function makeHandler() {
  let counter = 0;
  const repo = new InMemoryRestrictRepo(seed());
  const handler = createRestrictHandler({
    repo,
    now: () => new Date('2024-06-01T12:00:00.000Z'),
    generateId: () => `receipt-${++counter}`,
  });
  return { handler, repo };
}

describe('content.access.restrict handler', () => {
  it('restricts content on the happy path', async () => {
    const { handler, repo } = makeHandler();
    const resp = await handler({
      contentId: 'c-1',
      actorId: 'u-1',
      reason: 'policy violation',
      idempotencyKey: 'idem-1',
    });

    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    expect(resp.data.resultKind).toBe('restricted');
    expect(resp.data.restricted).toBe(true);
    expect(resp.data.contentId).toBe('c-1');
    expect(resp.data.receiptId).toBe('receipt-1');
    expect(resp.data.occurredAt).toBe('2024-06-01T12:00:00.000Z');

    const stored = await repo.findContent('c-1');
    expect(stored?.restricted).toBe(true);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = makeHandler();

    const missing = await handler({ actorId: 'u-1', reason: 'x' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.code).toBe('INVALID_ARGUMENT');

    const badType = await handler({
      contentId: 'c-1',
      actorId: 'u-1',
      reason: 'x',
      restrict: 'yes',
    });
    expect(badType.ok).toBe(false);
    if (badType.ok) return;
    expect(badType.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions', async () => {
    const { handler } = makeHandler();
    const req = {
      contentId: 'c-2',
      actorId: 'u-2',
      reason: 'spam',
      idempotencyKey: 'idem-2',
    };

    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.idempotencyKey).toBe('idem-2');
  });

  it('returns CONTENT_NOT_FOUND for unknown content', async () => {
    const { handler } = makeHandler();
    const resp = await handler({
      contentId: 'missing',
      actorId: 'u-1',
      reason: 'x',
    });
    expect(resp.ok).toBe(false);
    if (resp.ok) return;
    expect(resp.code).toBe('CONTENT_NOT_FOUND');
  });
});
