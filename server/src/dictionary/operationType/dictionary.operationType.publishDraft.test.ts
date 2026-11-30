import { describe, expect, it } from 'vitest';
import {
  createHandler,
  createInMemoryDeps,
  type OperationTypeDraftRecord,
} from './dictionary.operationType.publishDraft.handler.js';

function seedDraft(overrides: Partial<OperationTypeDraftRecord> = {}): OperationTypeDraftRecord {
  return {
    id: 'draft-1',
    code: 'OP_TYPE_A',
    name: 'Operation Type A',
    status: 'draft',
    version: 3,
    publishedVersion: null,
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

describe('dictionary.operationType.publishDraft', () => {
  it('publishes a draft successfully', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createHandler(deps);
    const res = await handler({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.draftId).toBe('draft-1');
    expect(res.data.code).toBe('OP_TYPE_A');
    expect(res.data.publishedVersion).toBe(3);
    expect(res.data.status).toBe('published');
    expect(res.data.receiptId.length).toBeGreaterThan(0);
    expect(res.data.idempotencyKey).toBe('key-1');

    const stored = await deps.operationTypeRepo.findById('draft-1');
    expect(stored?.status).toBe('published');
    expect(stored?.publishedVersion).toBe(3);
  });

  it('rejects invalid arguments', async () => {
    const handler = createHandler(createInMemoryDeps([seedDraft()]));
    const missingDraft = await handler({ idempotencyKey: 'key-1' });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) expect(missingDraft.errorCode).toBe('INVALID_ARGUMENT');

    const missingKey = await handler({ draftId: 'draft-1' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.errorCode).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.errorCode).toBe('INVALID_ARGUMENT');

    const badRemark = await handler({ draftId: 'draft-1', idempotencyKey: 'key-1', remark: '' });
    expect(badRemark.ok).toBe(false);
    if (!badRemark.ok) expect(badRemark.errorCode).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission', async () => {
    const deps = createInMemoryDeps([seedDraft()]);
    const handler = createHandler(deps);
    const first = await handler({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.publishedVersion).toBe(first.data.publishedVersion);

    const conflict = await handler({ draftId: 'draft-1', idempotencyKey: 'key-1', remark: 'changed' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.errorCode).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns DRAFT_NOT_FOUND and DRAFT_NOT_PUBLISHABLE', async () => {
    const handler = createHandler(createInMemoryDeps([seedDraft({ id: 'draft-2', status: 'published' })]));
    const notFound = await handler({ draftId: 'missing', idempotencyKey: 'key-x' });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.errorCode).toBe('DRAFT_NOT_FOUND');

    const notPublishable = await handler({ draftId: 'draft-2', idempotencyKey: 'key-y' });
    expect(notPublishable.ok).toBe(false);
    if (!notPublishable.ok) expect(notPublishable.errorCode).toBe('DRAFT_NOT_PUBLISHABLE');
  });
});
