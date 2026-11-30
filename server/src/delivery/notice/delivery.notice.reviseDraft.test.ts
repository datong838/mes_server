import { describe, expect, it } from 'vitest';
import {
  createHandler,
  createInMemoryDeps,
  validateRequest,
  type HandlerDeps,
  type NoticeRecord,
} from './delivery.notice.reviseDraft.handler.js';

function seedDeps(seed: NoticeRecord[] = []): HandlerDeps {
  const deps = createInMemoryDeps();
  let counter = 0;
  deps.idGenerator = () => `receipt-${++counter}`;
  deps.clock = { now: () => new Date('2024-05-01T10:00:00.000Z') };
  for (const record of seed) {
    void deps.noticeRepo.update(record);
  }
  return deps;
}

const baseNotice: NoticeRecord = {
  noticeId: 'notice-1',
  version: 3,
  title: 'Original title',
  body: 'Original body',
  channel: 'email',
  updatedAt: '2024-04-01T00:00:00.000Z',
};

const validRequest = {
  noticeId: 'notice-1',
  idempotencyKey: 'idem-abc',
  expectedVersion: 3,
  patch: { title: 'Revised title' },
  operatorId: 'user-42',
};

describe('delivery.notice.reviseDraft handler', () => {
  it('revises a draft on the happy path', async () => {
    const deps = seedDeps([baseNotice]);
    const handler = createHandler(deps);

    const result = await handler(validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.noticeId).toBe('notice-1');
    expect(result.data.version).toBe(4);
    expect(result.data.idempotencyKey).toBe('idem-abc');
    expect(result.data.receiptId).toBe('receipt-1');
    expect(result.data.revisedAt).toBe('2024-05-01T10:00:00.000Z');

    const stored = await deps.noticeRepo.findById('notice-1');
    expect(stored?.title).toBe('Revised title');
    expect(stored?.version).toBe(4);
  });

  it('rejects invalid arguments', async () => {
    const deps = seedDeps([baseNotice]);
    const handler = createHandler(deps);

    const missingKey = await handler({ ...validRequest, idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler({ ...validRequest, expectedVersion: 0 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler({ ...validRequest, patch: {} });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');

    const direct = validateRequest({ ...validRequest, patch: { title: 123 } });
    expect(direct.ok).toBe(false);
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = seedDeps([baseNotice]);
    const handler = createHandler(deps);

    const first = await handler(validRequest);
    const second = await handler(validRequest);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data).toEqual(first.data);

    const stored = await deps.noticeRepo.findById('notice-1');
    expect(stored?.version).toBe(4);

    const conflicting = await handler({ ...validRequest, patch: { title: 'Different title' } });
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports version conflict and missing notice', async () => {
    const deps = seedDeps([baseNotice]);
    const handler = createHandler(deps);

    const stale = await handler({ ...validRequest, expectedVersion: 2 });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe('VERSION_CONFLICT');

    const missing = await handler({ ...validRequest, noticeId: 'notice-x', idempotencyKey: 'idem-x' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('NOTICE_NOT_FOUND');
  });

  it('returns unchanged when patch matches current content', async () => {
    const deps = seedDeps([baseNotice]);
    const handler = createHandler(deps);

    const result = await handler({ ...validRequest, patch: { title: 'Original title' } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('unchanged');
    expect(result.data.version).toBe(3);
  });
});
