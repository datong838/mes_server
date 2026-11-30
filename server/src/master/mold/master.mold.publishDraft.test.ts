import { describe, expect, it } from 'vitest';
import {
  InMemoryMoldDraftRepo,
  PublishDraftService,
  createPublishDraftHandler,
  validatePublishDraftRequest,
} from './master.mold.publishDraft.handler.js';

function buildHandler() {
  const repo = new InMemoryMoldDraftRepo();
  repo.seedDraft({ draftId: 'draft-1', status: 'draft', version: 1 });
  const service = new PublishDraftService(repo, () => new Date('2024-01-01T00:00:00.000Z'), () => 'receipt-fixed');
  return { repo, handler: createPublishDraftHandler(service) };
}

describe('master.mold.publishDraft', () => {
  it('正常路径：发布草稿返回 published 回执', async () => {
    const { handler, repo } = buildHandler();
    const resp = await handler({ draftId: 'draft-1', idempotencyKey: 'idem-1', operatorId: 'u-1' });
    expect(resp.code).toBe('OK');
    expect(resp.resultKind).toBe('published');
    expect(resp.receiptId).toBe('receipt-fixed');
    expect(resp.idempotencyKey).toBe('idem-1');
    expect(resp.draftId).toBe('draft-1');
    expect(resp.version).toBe(2);
    const draft = await repo.findDraft('draft-1');
    expect(draft?.status).toBe('published');
    expect(draft?.publishedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('参数非法：缺少 draftId / idempotencyKey 返回 INVALID_ARGUMENT', async () => {
    const { handler } = buildHandler();
    const missingDraft = await handler({ idempotencyKey: 'idem-1' });
    expect(missingDraft.code).toBe('INVALID_ARGUMENT');
    expect(missingDraft.receiptId).toBeUndefined();

    const missingKey = await handler({ draftId: 'draft-1' });
    expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler(null);
    expect(notObject.code).toBe('INVALID_ARGUMENT');

    const badOperator = await handler({ draftId: 'draft-1', idempotencyKey: 'idem-1', operatorId: '' });
    expect(badOperator.code).toBe('INVALID_ARGUMENT');

    const validated = validatePublishDraftRequest({ draftId: '  ', idempotencyKey: 'idem-1' });
    expect(validated.ok).toBe(false);
  });

  it('重复提交：同一 idempotencyKey 返回 replayed 且不重复发布', async () => {
    const { handler, repo } = buildHandler();
    const first = await handler({ draftId: 'draft-1', idempotencyKey: 'idem-1' });
    expect(first.code).toBe('OK');
    expect(first.resultKind).toBe('published');

    const second = await handler({ draftId: 'draft-1', idempotencyKey: 'idem-1' });
    expect(second.code).toBe('OK');
    expect(second.resultKind).toBe('replayed');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);

    const draft = await repo.findDraft('draft-1');
    expect(draft?.version).toBe(2);
  });

  it('草稿不存在返回 NOT_FOUND，已发布草稿返回 CONFLICT', async () => {
    const { handler } = buildHandler();
    const notFound = await handler({ draftId: 'draft-x', idempotencyKey: 'idem-x' });
    expect(notFound.code).toBe('NOT_FOUND');

    await handler({ draftId: 'draft-1', idempotencyKey: 'idem-1' });
    const conflict = await handler({ draftId: 'draft-1', idempotencyKey: 'idem-2' });
    expect(conflict.code).toBe('CONFLICT');
    expect(conflict.version).toBe(2);
  });
});
