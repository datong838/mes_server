import { describe, expect, it } from 'vitest';
import {
  handler,
  isInventoryError,
  type DraftRecord,
  type IdempotencyRecord,
  type ReviseDraftDeps,
  type ReviseDraftRequest,
} from './inventory.count.reviseDraft.handler.js';

interface MemoryStore {
  drafts: Map<string, DraftRecord>;
  idempotency: Map<string, IdempotencyRecord>;
}

function makeDeps(store: MemoryStore, seq: { n: number }): ReviseDraftDeps {
  return {
    findDraft: async (draftId) => store.drafts.get(draftId) ?? null,
    saveDraft: async (record) => {
      store.drafts.set(record.draftId, record);
    },
    findIdempotency: async (key) => store.idempotency.get(key) ?? null,
    saveIdempotency: async (record) => {
      store.idempotency.set(record.idempotencyKey, record);
    },
    newId: () => `receipt-${++seq.n}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function seedDraft(store: MemoryStore): void {
  store.drafts.set('draft-1', {
    draftId: 'draft-1',
    status: 'draft',
    revision: 1,
    lines: [{ skuId: 'sku-a', bookQty: 10, countedQty: 10 }],
    remark: 'initial',
    updatedAt: '2023-12-31T00:00:00.000Z',
  });
}

function baseRequest(): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    operatorId: 'user-1',
    remark: 'revised',
    lines: [{ skuId: 'sku-a', bookQty: 10, countedQty: 8 }],
  };
}

describe('inventory.count.reviseDraft', () => {
  it('正常路径：修订草稿并返回新版本', async () => {
    const store: MemoryStore = { drafts: new Map(), idempotency: new Map() };
    seedDraft(store);
    const deps = makeDeps(store, { n: 0 });

    const result = await handler(baseRequest(), deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.draftId).toBe('draft-1');
    expect(result.value.revision).toBe(2);
    expect(result.value.receiptId).toBe('receipt-1');

    const saved = store.drafts.get('draft-1');
    expect(saved?.revision).toBe(2);
    expect(saved?.remark).toBe('revised');
    expect(saved?.lines[0]?.countedQty).toBe(8);
  });

  it('参数非法：缺少 draftId 返回 INVALID_ARGUMENT', async () => {
    const store: MemoryStore = { drafts: new Map(), idempotency: new Map() };
    seedDraft(store);
    const deps = makeDeps(store, { n: 0 });

    const bad = { ...baseRequest(), draftId: '' };
    const result = await handler(bad, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope', deps);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const badLine = await handler(
      { ...baseRequest(), lines: [{ skuId: 'sku-a', bookQty: -1, countedQty: 1 }] },
      deps,
    );
    expect(badLine.ok).toBe(false);
    if (badLine.ok) return;
    expect(badLine.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同幂等键返回 replayed 且不重复修订', async () => {
    const store: MemoryStore = { drafts: new Map(), idempotency: new Map() };
    seedDraft(store);
    const deps = makeDeps(store, { n: 0 });

    const first = await handler(baseRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(baseRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('replayed');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.revision).toBe(first.value.revision);
    expect(store.drafts.get('draft-1')?.revision).toBe(2);
  });

  it('幂等键冲突：相同键不同载荷返回 IDEMPOTENCY_CONFLICT', async () => {
    const store: MemoryStore = { drafts: new Map(), idempotency: new Map() };
    seedDraft(store);
    const deps = makeDeps(store, { n: 0 });

    const first = await handler(baseRequest(), deps);
    expect(first.ok).toBe(true);

    const conflict = await handler({ ...baseRequest(), remark: 'different' }, deps);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('草稿不存在或已锁定返回对应错误码', async () => {
    const store: MemoryStore = { drafts: new Map(), idempotency: new Map() };
    const deps = makeDeps(store, { n: 0 });

    const missing = await handler(baseRequest(), deps);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('DRAFT_NOT_FOUND');

    store.drafts.set('draft-1', {
      draftId: 'draft-1',
      status: 'locked',
      revision: 3,
      lines: [],
      remark: '',
      updatedAt: '2023-12-31T00:00:00.000Z',
    });
    const locked = await handler({ ...baseRequest(), idempotencyKey: 'idem-2' }, deps);
    expect(locked.ok).toBe(false);
    if (locked.ok) return;
    expect(locked.error.code).toBe('DRAFT_LOCKED');
  });

  it('isInventoryError 泛型守卫可正确收窄', () => {
    const err = { code: 'DRAFT_NOT_FOUND', message: 'x' } as const;
    expect(isInventoryError(err)).toBe(true);
    expect(isInventoryError({ foo: 1 })).toBe(false);
  });
});
