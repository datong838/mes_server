import { describe, expect, it } from 'vitest';
import {
  createHandler,
  createInMemoryDraftRepo,
  createInMemoryReceiptRepo,
  isHandlerError,
  type DraftRecord,
  type HandlerDeps,
  type HandlerResult,
} from './rule.qualityObligation.reviseNativeDraft.handler.js';

function makeDeps(seed: readonly DraftRecord[] = []): HandlerDeps {
  let counter = 0;
  return {
    draftRepo: createInMemoryDraftRepo(seed),
    receiptRepo: createInMemoryReceiptRepo(),
    newId: () => `receipt-${++counter}`,
    now: () => '2024-01-01T00:00:00.000Z',
  };
}

const seedDraft: DraftRecord = {
  draftId: 'draft-1',
  nativeDraft: '{"clause":"v1"}',
  revision: 1,
  updatedAt: '2023-12-31T00:00:00.000Z',
};

function expectOk(result: HandlerResult) {
  if (isHandlerError(result)) {
    throw new Error(`expected ok but got error: ${result.code} ${result.message}`);
  }
  return result.data;
}

function expectErr(result: HandlerResult) {
  if (!isHandlerError(result)) {
    throw new Error('expected error but got ok');
  }
  return result;
}

describe('rule.qualityObligation.reviseNativeDraft', () => {
  it('正常路径：修订草稿并返回回执', async () => {
    const handler = createHandler(makeDeps([seedDraft]));
    const result = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      nativeDraft: '{"clause":"v2"}',
      note: 'update clause',
      expectedRevision: 1,
    });
    const data = expectOk(result);
    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.revision).toBe(2);
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.receiptId).toBe('receipt-1');
  });

  it('参数非法：缺少 draftId / nativeDraft 返回 INVALID_ARGUMENT', async () => {
    const handler = createHandler(makeDeps([seedDraft]));

    const missingDraftId = expectErr(
      await handler({ idempotencyKey: 'idem-x', nativeDraft: '{}' }),
    );
    expect(missingDraftId.code).toBe('INVALID_ARGUMENT');

    const missingNative = expectErr(
      await handler({ draftId: 'draft-1', idempotencyKey: 'idem-y' }),
    );
    expect(missingNative.code).toBe('INVALID_ARGUMENT');

    const badRevision = expectErr(
      await handler({
        draftId: 'draft-1',
        idempotencyKey: 'idem-z',
        nativeDraft: '{}',
        expectedRevision: -1,
      }),
    );
    expect(badRevision.code).toBe('INVALID_ARGUMENT');

    const notObject = expectErr(await handler(null));
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：同一 idempotencyKey 幂等回放，不重复递增版本', async () => {
    const deps = makeDeps([seedDraft]);
    const handler = createHandler(deps);
    const req = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      nativeDraft: '{"clause":"v2"}',
    };

    const first = expectOk(await handler(req));
    expect(first.resultKind).toBe('revised');
    expect(first.revision).toBe(2);

    const second = expectOk(await handler(req));
    expect(second.resultKind).toBe('replayed');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.revision).toBe(2);

    const draft = await deps.draftRepo.findById('draft-1');
    expect(draft?.revision).toBe(2);
  });

  it('草稿不存在返回 DRAFT_NOT_FOUND；版本冲突返回 REVISION_CONFLICT', async () => {
    const handler = createHandler(makeDeps([seedDraft]));

    const notFound = expectErr(
      await handler({
        draftId: 'missing',
        idempotencyKey: 'idem-nf',
        nativeDraft: '{}',
      }),
    );
    expect(notFound.code).toBe('DRAFT_NOT_FOUND');

    const conflict = expectErr(
      await handler({
        draftId: 'draft-1',
        idempotencyKey: 'idem-cf',
        nativeDraft: '{}',
        expectedRevision: 5,
      }),
    );
    expect(conflict.code).toBe('REVISION_CONFLICT');
  });
});
