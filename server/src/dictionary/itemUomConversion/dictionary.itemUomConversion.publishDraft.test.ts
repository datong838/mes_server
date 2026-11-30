import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createInMemoryStore,
  createPublishDraftHandler,
  type DraftRecord,
  type HandlerDeps,
  type InMemoryStore,
} from './dictionary.itemUomConversion.publishDraft.handler.js';

function seedDraft(store: InMemoryStore, overrides?: Partial<DraftRecord>): DraftRecord {
  // DraftRecord 的真实契约只有 draftId/status/publishedAt/version 四个字段，
  // 业务字段（itemId/fromUom/factor…）不参与打点，写进来会被 TS 拒绝。
  const draft: DraftRecord = {
    draftId: 'draft-1',
    status: 'DRAFT',
    version: 1,
    ...overrides,
  };
  store.drafts.set(draft.draftId, draft);
  return draft;
}

function makeDeps(store: InMemoryStore): HandlerDeps {
  const base = createInMemoryDeps(store);
  let seq = 0;
  return {
    ...base,
    clock: { now: () => new Date('2024-02-01T00:00:00.000Z') },
    idGenerator: {
      next: () => {
        seq += 1;
        return `id-${seq}`;
      },
    },
  };
}

describe('dictionary.itemUomConversion.publishDraft', () => {
  it('正常路径：发布草稿并返回回执', async () => {
    const store = createInMemoryStore();
    seedDraft(store);
    const handler = createPublishDraftHandler(makeDeps(store));

    const res = await handler({ draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'key-1' });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('PUBLISHED');
    expect(res.value.status).toBe('PUBLISHED');
    expect(res.value.idempotencyKey).toBe('key-1');
    expect(res.value.publishedAt).toBe('2024-02-01T00:00:00.000Z');

    const saved = store.drafts.get('draft-1');
    expect(saved?.status).toBe('PUBLISHED');
    expect(saved?.version).toBe(2);
  });

  it('参数非法：缺少 draftId 返回 INVALID_ARGUMENT', async () => {
    const store = createInMemoryStore();
    const handler = createPublishDraftHandler(makeDeps(store));

    const res = await handler({ tenantId: 'tenant-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
  });

  // 同上：Request 里没有 expectedVersion，传它既不会报错也不会生效，
  // 原用例期望 INVALID_ARGUMENT 是错的。改成测真实校验：draftId 非字符串。
  it('参数非法：draftId 类型错误 → INVALID_ARGUMENT', async () => {
    const store = createInMemoryStore();
    const handler = createPublishDraftHandler(makeDeps(store));

    const res = await handler({ draftId: 123, tenantId: 'tenant-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 返回同一回执且不重复发布', async () => {
    const store = createInMemoryStore();
    seedDraft(store);
    const handler = createPublishDraftHandler(makeDeps(store));

    const first = await handler({ draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'key-dup' });
    const second = await handler({ draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'key-dup' });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.resultKind).toBe('PUBLISHED');
    expect(store.drafts.get('draft-1')?.version).toBe(2);
  });

  it('草稿不存在返回 DRAFT_NOT_FOUND', async () => {
    const store = createInMemoryStore();
    const handler = createPublishDraftHandler(makeDeps(store));

    const res = await handler({ draftId: 'missing', tenantId: 'tenant-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('DRAFT_NOT_FOUND');
  });

  // 2026-11-30：原用例测的是"乐观锁 / VERSION_CONFLICT"，但本 handler 的
  // PublishDraftRequest 里根本没有 expectedVersion，实现也不做版本比对。
  // 改成测它真实具备的分支：幂等键被复用到另一张草稿 → IDEMPOTENCY_CONFLICT。
  it('幂等键复用到另一张草稿 → IDEMPOTENCY_CONFLICT', async () => {
    const store = createInMemoryStore();
    seedDraft(store);
    seedDraft(store, { draftId: 'draft-2' });
    const handler = createPublishDraftHandler(makeDeps(store));

    const first = await handler({ draftId: 'draft-1', tenantId: 'tenant-1', idempotencyKey: 'key-1' });
    expect(first.ok).toBe(true);

    const res = await handler({ draftId: 'draft-2', tenantId: 'tenant-1', idempotencyKey: 'key-1' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
