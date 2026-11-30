import { describe, expect, it } from 'vitest';
import {
  createReviseDraftHandler,
  type DraftRecord,
  type HandlerDeps,
  type IdempotencyRecord,
} from './rule.sharedAllocation.reviseDraft.handler.js';

const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');
const DRAFT_ID = 'draft-1';
const BASE_ALLOC = { factoryId: 'F1', ratio: 0.5 };

/**
 * 2026-11-30 重写：原测试 import 的是 handler / reviseDraft /
 * validateReviseDraftRequest / SharedAllocationReviseDraftError / SharedAllocationDraft，
 * 实现里一个都没有（只有 createReviseDraftHandler / createInMemoryDeps），
 * 类型 12 处报错。现按真实契约重写，并自己注入内存 repo 以便 seed。
 */
function makeDeps(seed: DraftRecord[] = []) {
  const drafts = new Map<string, DraftRecord>();
  const idem = new Map<string, IdempotencyRecord>();
  let seq = 0;
  const deps: HandlerDeps = {
    drafts: {
      async get(draftId: string) {
        const found = drafts.get(draftId);
        return found ? { ...found } : null;
      },
      async updateIfRevision(draftId: string, expectedRevision: number, next: DraftRecord) {
        const cur = drafts.get(draftId);
        if (!cur || cur.revision !== expectedRevision) return false;
        drafts.set(draftId, { ...next });
        return true;
      },
    },
    idempotency: {
      async get(key: string) {
        const found = idem.get(key);
        return found ? { ...found } : null;
      },
      async put(record: IdempotencyRecord) {
        idem.set(record.idempotencyKey, { ...record });
      },
    },
    clock: { now: () => FIXED_NOW },
    newReceiptId: () => `rcpt_${(seq += 1)}`,
  };
  for (const d of seed) drafts.set(d.draftId, { ...d });
  return { deps, drafts, handler: createReviseDraftHandler(deps) };
}

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: DRAFT_ID,
    revision: 1,
    allocation: { ...BASE_ALLOC },
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...overrides,
  };
}

function req(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    idempotencyKey: 'idem-1',
    draftId: DRAFT_ID,
    expectedRevision: 1,
    allocation: { factoryId: 'F1', ratio: 0.7 },
    ...overrides,
  };
}

describe('rule.sharedAllocation.reviseDraft', () => {
  it('修订成功：revision +1、resultKind=revised、分配被更新', async () => {
    const { handler, drafts } = makeDeps([seedDraft()]);
    const res = await handler(req());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('revised');
    expect(res.value.revision).toBe(2);
    expect(res.value.draftId).toBe(DRAFT_ID);
    expect(res.value.revisedAt).toBe(FIXED_NOW.toISOString());

    const stored = drafts.get(DRAFT_ID);
    expect(stored?.revision).toBe(2);
    expect(stored?.allocation).toMatchObject({ ratio: 0.7 });
  });

  it('分配没变：resultKind=unchanged、revision 不动', async () => {
    const { handler, drafts } = makeDeps([seedDraft()]);
    const res = await handler(req({ allocation: { ...BASE_ALLOC } }));

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('unchanged');
    expect(res.value.revision).toBe(1);
    expect(drafts.get(DRAFT_ID)?.revision).toBe(1);
  });

  it('参数非法：缺 draftId → INVALID_REQUEST', async () => {
    const { handler } = makeDeps([seedDraft()]);
    const res = await handler({ idempotencyKey: 'idem-1', expectedRevision: 1, allocation: {} });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_REQUEST');
  });

  it('草稿不存在 → DRAFT_NOT_FOUND', async () => {
    const { handler } = makeDeps([]);
    const res = await handler(req());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('乐观锁：expectedRevision 不符 → REVISION_CONFLICT', async () => {
    const { handler } = makeDeps([seedDraft({ revision: 5 })]);
    const res = await handler(req({ expectedRevision: 1 }));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('REVISION_CONFLICT');
    expect(res.error.details).toMatchObject({ expectedRevision: 1, actualRevision: 5 });
  });

  it('幂等重放：同 key 同 payload → 返回同一回执，revision 不再 +1', async () => {
    const { handler, drafts } = makeDeps([seedDraft()]);

    const first = await handler(req());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.revision).toBe(2);

    const second = await handler(req());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(drafts.get(DRAFT_ID)?.revision).toBe(2);
  });

  it('幂等冲突：同 key 不同 payload → IDEMPOTENCY_CONFLICT', async () => {
    const { handler } = makeDeps([seedDraft()]);

    await handler(req());
    const res = await handler(req({ allocation: { factoryId: 'F1', ratio: 0.9 } }));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
