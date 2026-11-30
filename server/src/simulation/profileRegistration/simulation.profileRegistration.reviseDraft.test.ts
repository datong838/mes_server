import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  createInMemoryReceiptRepo,
  handler,
  isHandlerError,
  type DraftRecord,
  type HandlerDeps,
  type ReviseDraftResponse,
} from './simulation.profileRegistration.reviseDraft.handler.js';

function makeDeps(seed?: DraftRecord[]): HandlerDeps {
  let counter = 0;
  return {
    draftRepo: createInMemoryDraftRepo(
      seed ?? [
        {
          draftId: 'draft-1',
          profileId: 'profile-1',
          revision: 1,
          fields: { name: 'Alice' },
          updatedAt: '2024-01-01T00:00:00.000Z',
        },
      ],
    ),
    receiptRepo: createInMemoryReceiptRepo(),
    newId: () => `id-${++counter}`,
    now: () => '2024-02-02T00:00:00.000Z',
  };
}

function validRequest(): Record<string, unknown> {
  return {
    draftId: 'draft-1',
    profileId: 'profile-1',
    expectedRevision: 1,
    fields: { name: 'Bob' },
    idempotencyKey: 'key-1',
  };
}

describe('simulation.profileRegistration.reviseDraft', () => {
  it('正常路径：修订草稿并返回新版本', () => {
    const deps = makeDeps();
    const result = handler(validRequest(), deps);
    expect(isHandlerError(result)).toBe(false);
    if (isHandlerError(result)) {
      throw new Error('unexpected error');
    }
    const data: ReviseDraftResponse = result.data;
    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.revision).toBe(2);
    expect(data.idempotencyKey).toBe('key-1');
    expect(data.updatedAt).toBe('2024-02-02T00:00:00.000Z');
    expect(data.receiptId.length).toBeGreaterThan(0);

    const stored = deps.draftRepo?.getById('draft-1');
    expect(stored?.revision).toBe(2);
    expect(stored?.fields).toEqual({ name: 'Bob' });
  });

  it('参数非法：缺少 draftId 返回 INVALID_ARGUMENT', () => {
    const deps = makeDeps();
    const bad = validRequest();
    delete bad['draftId'];
    const result = handler(bad, deps);
    expect(isHandlerError(result)).toBe(true);
    if (!isHandlerError(result)) {
      throw new Error('expected error');
    }
    expect(result.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：expectedRevision 非整数返回 INVALID_ARGUMENT', () => {
    const deps = makeDeps();
    const bad = { ...validRequest(), expectedRevision: 1.5 };
    const result = handler(bad, deps);
    expect(isHandlerError(result)).toBe(true);
    if (!isHandlerError(result)) {
      throw new Error('expected error');
    }
    expect(result.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：fields 为空对象返回 INVALID_ARGUMENT', () => {
    const deps = makeDeps();
    const bad = { ...validRequest(), fields: {} };
    const result = handler(bad, deps);
    expect(isHandlerError(result)).toBe(true);
    if (!isHandlerError(result)) {
      throw new Error('expected error');
    }
    expect(result.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 返回 replayed 且不重复递增版本', () => {
    const deps = makeDeps();
    const first = handler(validRequest(), deps);
    expect(isHandlerError(first)).toBe(false);
    if (isHandlerError(first)) {
      throw new Error('unexpected error');
    }
    const second = handler(validRequest(), deps);
    expect(isHandlerError(second)).toBe(false);
    if (isHandlerError(second)) {
      throw new Error('unexpected error');
    }
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.revision).toBe(first.data.revision);
    expect(deps.draftRepo?.getById('draft-1')?.revision).toBe(2);
  });

  it('版本冲突：expectedRevision 与当前不一致返回 REVISION_CONFLICT', () => {
    const deps = makeDeps();
    const bad = { ...validRequest(), expectedRevision: 5, idempotencyKey: 'key-conflict' };
    const result = handler(bad, deps);
    expect(isHandlerError(result)).toBe(true);
    if (!isHandlerError(result)) {
      throw new Error('expected error');
    }
    expect(result.code).toBe('REVISION_CONFLICT');
  });

  it('草稿不存在：返回 NOT_FOUND', () => {
    const deps = makeDeps();
    const bad = { ...validRequest(), draftId: 'missing', idempotencyKey: 'key-missing' };
    const result = handler(bad, deps);
    expect(isHandlerError(result)).toBe(true);
    if (!isHandlerError(result)) {
      throw new Error('expected error');
    }
    expect(result.code).toBe('NOT_FOUND');
  });
});
