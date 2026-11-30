import { describe, expect, it } from 'vitest';
import {
  createInMemoryRepo,
  createReviseDraftHandler,
  isHandlerError,
  validateRequest,
  type DraftRecord,
  type HandlerResult,
  type ReviseDraftDeps,
  type ReviseDraftRepo,
} from './rule.cutting.reviseDraft.handler.js';

function seedRepo(draft: DraftRecord): ReviseDraftRepo {
  const repo = createInMemoryRepo();
  void repo.saveDraft(draft);
  return repo;
}

function makeDeps(repo: ReviseDraftRepo): ReviseDraftDeps {
  let counter = 0;
  return {
    repo,
    newId: () => `receipt-${++counter}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function expectOk(result: HandlerResult) {
  if (!result.ok) {
    throw new Error(`expected ok, got error: ${result.error.code} ${result.error.message}`);
  }
  return result.data;
}

function expectErr(result: HandlerResult) {
  if (result.ok) {
    throw new Error('expected error, got ok');
  }
  return result.error;
}

describe('rule.cutting.reviseDraft', () => {
  it('正常路径：修订草稿并返回回执', async () => {
    const repo = seedRepo({
      draftId: 'draft-1',
      version: 1,
      content: { name: 'old', width: 100 },
      updatedAt: '2023-12-31T00:00:00.000Z',
    });
    const handler = createReviseDraftHandler(makeDeps(repo));

    const result = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      patch: { width: 120 },
      expectedVersion: 1,
    });

    const data = expectOk(result);
    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.version).toBe(2);
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.receiptId).toBe('receipt-1');
    expect(data.revisedAt).toBe('2024-01-01T00:00:00.000Z');

    const stored = await repo.getDraft('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.version).toBe(2);
    expect(stored?.content).toEqual({ name: 'old', width: 120 });
  });

  it('参数非法：缺少 draftId / patch 为空 / expectedVersion 非法', async () => {
    const repo = seedRepo({
      draftId: 'draft-1',
      version: 1,
      content: { name: 'old' },
      updatedAt: '2023-12-31T00:00:00.000Z',
    });
    const handler = createReviseDraftHandler(makeDeps(repo));

    const missingDraftId = expectErr(
      await handler({ idempotencyKey: 'idem-x', patch: { a: 1 } }),
    );
    expect(missingDraftId.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = expectErr(
      await handler({ draftId: 'draft-1', idempotencyKey: 'idem-y', patch: {} }),
    );
    expect(emptyPatch.code).toBe('INVALID_ARGUMENT');

    const badVersion = expectErr(
      await handler({
        draftId: 'draft-1',
        idempotencyKey: 'idem-z',
        patch: { a: 1 },
        expectedVersion: 0,
      }),
    );
    expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const notObject = expectErr(await handler('not-an-object'));
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交（幂等）：同一 idempotencyKey 返回同一回执且不重复写', async () => {
    const repo = seedRepo({
      draftId: 'draft-1',
      version: 1,
      content: { name: 'old' },
      updatedAt: '2023-12-31T00:00:00.000Z',
    });
    const handler = createReviseDraftHandler(makeDeps(repo));

    const req = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      patch: { name: 'new' },
    };

    const first = expectOk(await handler(req));
    expect(first.resultKind).toBe('revised');
    expect(first.version).toBe(2);

    const second = expectOk(await handler(req));
    expect(second.resultKind).toBe('replayed');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);

    const stored = await repo.getDraft('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('草稿不存在返回 DRAFT_NOT_FOUND，版本冲突返回 VERSION_CONFLICT', async () => {
    const repo = seedRepo({
      draftId: 'draft-1',
      version: 3,
      content: { name: 'old' },
      updatedAt: '2023-12-31T00:00:00.000Z',
    });
    const handler = createReviseDraftHandler(makeDeps(repo));

    const notFound = expectErr(
      await handler({ draftId: 'missing', idempotencyKey: 'idem-nf', patch: { a: 1 } }),
    );
    expect(notFound.code).toBe('DRAFT_NOT_FOUND');

    const conflict = expectErr(
      await handler({
        draftId: 'draft-1',
        idempotencyKey: 'idem-cf',
        patch: { a: 1 },
        expectedVersion: 1,
      }),
    );
    expect(conflict.code).toBe('VERSION_CONFLICT');
  });

  it('validateRequest 与 isHandlerError 行为正确', () => {
    const ok = validateRequest({
      draftId: 'd',
      idempotencyKey: 'k',
      patch: { a: 1 },
      operator: 'alice',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.operator).toBe('alice');
      expect(ok.value.expectedVersion).toBeUndefined();
    }

    const bad = validateRequest({ draftId: 'd', idempotencyKey: 'k', patch: { a: 1 }, operator: '' });
    expect(bad.ok).toBe(false);

    const err = { code: 'INVALID_ARGUMENT', message: 'x' } as const;
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError({ foo: 1 })).toBe(false);
  });
});
