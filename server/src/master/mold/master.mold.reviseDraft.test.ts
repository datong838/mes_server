import { describe, expect, it } from 'vitest';

import {
  ERROR_CODES,
  InMemoryDraftRepo,
  InMemoryIdempotencyRepo,
  createReviseDraftHandler,
  type MoldDraft,
  type ReviseDraftRequest,
} from './master.mold.reviseDraft.handler.js';

function seedDraft(overrides: Partial<MoldDraft> = {}): MoldDraft {
  return {
    draftId: 'draft-001',
    name: 'Mold-A',
    spec: 'spec-v1',
    revision: 1,
    status: 'draft',
    updatedBy: 'system',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: MoldDraft[] = [seedDraft()]) {
  const draftRepo = new InMemoryDraftRepo(seed);
  const idempotencyRepo = new InMemoryIdempotencyRepo();
  let counter = 0;
  const handler = createReviseDraftHandler({
    draftRepo,
    idempotencyRepo,
    now: () => new Date('2024-06-01T12:00:00.000Z'),
    newReceiptId: () => `rcpt-test-${++counter}`,
  });
  return { handler, draftRepo, idempotencyRepo };
}

function validRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-001',
    idempotencyKey: 'idem-001',
    operator: 'alice',
    name: 'Mold-A-Rev2',
    spec: 'spec-v2',
    revision: 2,
    ...overrides,
  };
}

describe('master.mold.reviseDraft handler', () => {
  it('正常路径：修订草稿成功并返回回执', () => {
    const { handler, draftRepo } = buildHandler();

    const resp = handler(validRequest());

    expect(resp.ok).toBe(true);
    expect(resp.code).toBe('OK');
    expect(resp.resultKind).toBe('revised');
    expect(resp.receiptId).toBe('rcpt-test-1');
    expect(resp.idempotencyKey).toBe('idem-001');
    expect(resp.draft).toMatchObject({
      draftId: 'draft-001',
      name: 'Mold-A-Rev2',
      spec: 'spec-v2',
      revision: 2,
      status: 'draft',
      updatedBy: 'alice',
      updatedAt: '2024-06-01T12:00:00.000Z',
    });

    const persisted = draftRepo.findById('draft-001');
    expect(persisted?.name).toBe('Mold-A-Rev2');
    expect(persisted?.revision).toBe(2);
  });

  it('参数非法：缺少 draftId / 非法 revision / 无任何修订字段均返回 INVALID_ARGUMENT', () => {
    const { handler } = buildHandler();

    const missingDraftId = handler({ idempotencyKey: 'k1', operator: 'alice', name: 'x' });
    expect(missingDraftId.ok).toBe(false);
    expect(missingDraftId.code).toBe(ERROR_CODES.INVALID_ARGUMENT);

    const badRevision = handler(validRequest({ revision: 0 }));
    expect(badRevision.ok).toBe(false);
    expect(badRevision.code).toBe(ERROR_CODES.INVALID_ARGUMENT);

    const noFields = handler({ draftId: 'draft-001', idempotencyKey: 'k2', operator: 'alice' });
    expect(noFields.ok).toBe(false);
    expect(noFields.code).toBe(ERROR_CODES.INVALID_ARGUMENT);

    const notObject = handler('not-an-object');
    expect(notObject.ok).toBe(false);
    expect(notObject.code).toBe(ERROR_CODES.INVALID_ARGUMENT);
  });

  it('重复提交：相同 idempotencyKey 返回首次结果且不重复写入', () => {
    const { handler, draftRepo } = buildHandler();

    const first = handler(validRequest());
    expect(first.ok).toBe(true);
    expect(first.resultKind).toBe('revised');

    const second = handler(validRequest({ name: 'Mold-A-Rev3', revision: 3 }));
    expect(second.ok).toBe(true);
    expect(second.resultKind).toBe('replayed');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.draft).toEqual(first.draft);

    const persisted = draftRepo.findById('draft-001');
    expect(persisted?.name).toBe('Mold-A-Rev2');
    expect(persisted?.revision).toBe(2);
  });

  it('草稿不存在：返回 DRAFT_NOT_FOUND', () => {
    const { handler } = buildHandler();

    const resp = handler(validRequest({ draftId: 'draft-missing' }));
    expect(resp.ok).toBe(false);
    expect(resp.code).toBe(ERROR_CODES.DRAFT_NOT_FOUND);
  });
});
