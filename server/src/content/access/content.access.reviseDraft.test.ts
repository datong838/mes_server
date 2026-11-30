import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  createReviseDraftHandler,
  isReviseDraftError,
  newIdempotencyKey,
  type DraftRecord,
  type ReviseDraftRequest,
  type ReviseDraftResult,
} from './content.access.reviseDraft.handler.js';

const FIXED_NOW = 1_700_000_000_000;

function seedDraft(overrides?: Partial<DraftRecord>): DraftRecord {
  return {
    draftId: 'draft-1',
    title: 'Original',
    content: 'hello',
    version: 1,
    updatedAt: new Date(FIXED_NOW).toISOString(),
    ...overrides,
  };
}

function makeHandler(seed: readonly DraftRecord[] = [seedDraft()]) {
  const repo = createInMemoryDraftRepo(seed);
  const handler = createReviseDraftHandler({ repo, now: () => FIXED_NOW });
  return { repo, handler };
}

function validRequest(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: newIdempotencyKey(),
    expectedVersion: 1,
    content: 'revised content',
    actorId: 'user-1',
    ...overrides,
  };
}

describe('content.access.reviseDraft', () => {
  it('正常路径：修订成功并递增版本', async () => {
    const { handler, repo } = makeHandler();
    const req = validRequest({ title: 'New Title' });

    const resp = await handler(req);
    expect(isReviseDraftError(resp)).toBe(false);
    if (isReviseDraftError(resp)) return;

    const ok = resp as ReviseDraftResult;
    expect(ok.kind).toBe('ok');
    expect(ok.resultKind).toBe('revised');
    expect(ok.draftId).toBe('draft-1');
    expect(ok.version).toBe(2);
    expect(ok.idempotencyKey).toBe(req.idempotencyKey);
    expect(ok.revisedAt).toBe(new Date(FIXED_NOW).toISOString());

    const stored = await repo.findById('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.content).toBe('revised content');
    expect(stored?.title).toBe('New Title');
    expect(stored?.version).toBe(2);
  });

  it('参数非法：缺少 draftId / expectedVersion 非整数 / content 非字符串', async () => {
    const { handler } = makeHandler();

    const missingDraftId = await handler({
      idempotencyKey: 'k1',
      expectedVersion: 1,
      content: 'x',
      actorId: 'user-1',
    });
    expect(isReviseDraftError(missingDraftId)).toBe(true);
    if (isReviseDraftError(missingDraftId)) {
      expect(missingDraftId.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler(validRequest({ expectedVersion: 1.5 }));
    expect(isReviseDraftError(badVersion)).toBe(true);
    if (isReviseDraftError(badVersion)) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const badContent = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'k2',
      expectedVersion: 1,
      content: 42,
      actorId: 'user-1',
    });
    expect(isReviseDraftError(badContent)).toBe(true);
    if (isReviseDraftError(badContent)) {
      expect(badContent.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler(null);
    expect(isReviseDraftError(notObject)).toBe(true);
    if (isReviseDraftError(notObject)) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交（幂等）：同一 idempotencyKey 回放同一结果且不重复递增版本', async () => {
    const { handler, repo } = makeHandler();
    const req = validRequest();

    const first = await handler(req);
    expect(isReviseDraftError(first)).toBe(false);
    if (isReviseDraftError(first)) return;

    const second = await handler(req);
    expect(isReviseDraftError(second)).toBe(false);
    if (isReviseDraftError(second)) return;

    expect(second).toEqual(first);
    expect(second.version).toBe(2);

    const stored = await repo.findById('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('版本冲突：expectedVersion 与当前版本不一致返回 VERSION_CONFLICT', async () => {
    const { handler } = makeHandler();
    const resp = await handler(validRequest({ expectedVersion: 5 }));
    expect(isReviseDraftError(resp)).toBe(true);
    if (isReviseDraftError(resp)) {
      expect(resp.code).toBe('VERSION_CONFLICT');
    }
  });

  it('草稿不存在：返回 DRAFT_NOT_FOUND', async () => {
    const { handler } = makeHandler([]);
    const resp = await handler(validRequest({ draftId: 'missing' }));
    expect(isReviseDraftError(resp)).toBe(true);
    if (isReviseDraftError(resp)) {
      expect(resp.code).toBe('DRAFT_NOT_FOUND');
    }
  });

  it('幂等键跨草稿复用：返回 IDEMPOTENCY_MISMATCH', async () => {
    const { handler } = makeHandler([
      seedDraft(),
      seedDraft({ draftId: 'draft-2' }),
    ]);
    const key = newIdempotencyKey();

    const first = await handler(validRequest({ idempotencyKey: key }));
    expect(isReviseDraftError(first)).toBe(false);

    const second = await handler(
      validRequest({ idempotencyKey: key, draftId: 'draft-2' }),
    );
    expect(isReviseDraftError(second)).toBe(true);
    if (isReviseDraftError(second)) {
      expect(second.code).toBe('IDEMPOTENCY_MISMATCH');
    }
  });
});
