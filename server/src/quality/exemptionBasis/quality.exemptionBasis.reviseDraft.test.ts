import { describe, expect, it } from 'vitest';
import {
  handler,
  isHandlerError,
  type ExemptionBasisDraftRecord,
  type HandlerDeps,
  type ReviseDraftRepo,
  type ReviseReceiptRecord,
} from './quality.exemptionBasis.reviseDraft.handler.js';

interface MemoryStore {
  drafts: Map<string, ExemptionBasisDraftRecord>;
  receipts: Map<string, ReviseReceiptRecord>;
}

function createRepo(store: MemoryStore): ReviseDraftRepo {
  return {
    async getDraft(draftId: string) {
      return store.drafts.get(draftId);
    },
    async saveDraft(record: ExemptionBasisDraftRecord) {
      store.drafts.set(record.draftId, record);
    },
    async getReceipt(idempotencyKey: string) {
      return store.receipts.get(idempotencyKey);
    },
    async saveReceipt(record: ReviseReceiptRecord) {
      store.receipts.set(record.idempotencyKey, record);
    },
  };
}

function createDeps(store: MemoryStore): HandlerDeps {
  let seq = 0;
  return {
    repo: createRepo(store),
    newId: () => `receipt-${++seq}`,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
  };
}

function seedDraft(store: MemoryStore): void {
  store.drafts.set('draft-1', {
    draftId: 'draft-1',
    version: 1,
    basisText: 'original basis',
    basisCode: 'CODE-1',
    remark: 'initial',
    updatedAt: '2023-12-31T00:00:00.000Z',
  });
}

function validRequest() {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 1,
    operatorId: 'user-1',
    patch: { basisText: 'revised basis' },
  };
}

describe('quality.exemptionBasis.reviseDraft', () => {
  it('正常路径：修订草稿并返回新版本', async () => {
    const store: MemoryStore = { drafts: new Map(), receipts: new Map() };
    seedDraft(store);
    const deps = createDeps(store);

    const result = await handler(validRequest(), deps);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.version).toBe(2);
    expect(result.value.draftId).toBe('draft-1');
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.receiptId).toBe('receipt-1');

    const saved = store.drafts.get('draft-1');
    expect(saved?.version).toBe(2);
    expect(saved?.basisText).toBe('revised basis');
    expect(saved?.basisCode).toBe('CODE-1');
  });

  it('参数非法：缺少 draftId 返回 INVALID_ARGUMENT', async () => {
    const store: MemoryStore = { drafts: new Map(), receipts: new Map() };
    seedDraft(store);
    const deps = createDeps(store);

    const bad = { ...validRequest(), draftId: '' };
    const result = await handler(bad, deps);

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(isHandlerError(result.error)).toBe(true);
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：patch 为空返回 INVALID_ARGUMENT', async () => {
    const store: MemoryStore = { drafts: new Map(), receipts: new Map() };
    seedDraft(store);
    const deps = createDeps(store);

    const bad = { ...validRequest(), patch: {} };
    const result = await handler(bad, deps);

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 返回 replayed 且不重复写', async () => {
    const store: MemoryStore = { drafts: new Map(), receipts: new Map() };
    seedDraft(store);
    const deps = createDeps(store);

    const first = await handler(validRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error('expected success');
    }

    const second = await handler(validRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error('expected success');
    }
    expect(second.value.resultKind).toBe('replayed');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.version).toBe(first.value.version);
    expect(store.drafts.get('draft-1')?.version).toBe(2);
  });

  it('版本冲突：expectedVersion 不匹配返回 VERSION_CONFLICT', async () => {
    const store: MemoryStore = { drafts: new Map(), receipts: new Map() };
    seedDraft(store);
    const deps = createDeps(store);

    const bad = { ...validRequest(), expectedVersion: 5 };
    const result = await handler(bad, deps);

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('VERSION_CONFLICT');
  });
});
