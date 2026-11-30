import { describe, it, expect, beforeEach } from 'vitest';
import {
  handler,
  InMemoryReceptionRepo,
  resetDefaultRepo,
  validateRequest,
  type Clock,
  type DraftRecord,
  type ReviseDraftRequest,
} from './bill.reception.reviseDraft.handler.js';

const fixedClock: Clock = { now: () => '2024-01-01T00:00:00.000Z' };

function seedDraft(repo: InMemoryReceptionRepo, overrides: Partial<DraftRecord> = {}): DraftRecord {
  const draft: DraftRecord = {
    receiptId: 'R-1001',
    status: 'draft',
    version: 1,
    lines: [{ lineNo: 1, skuId: 'SKU-A', qty: 10 }],
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
  repo.saveDraft(draft);
  return draft;
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    receiptId: 'R-1001',
    idempotencyKey: 'idem-001',
    expectedVersion: 1,
    lines: [
      { lineNo: 1, skuId: 'SKU-A', qty: 20 },
      { lineNo: 2, skuId: 'SKU-B', qty: 5, remark: 'new line' },
    ],
    remark: 'revised',
    ...overrides,
  };
}

describe('bill.reception.reviseDraft', () => {
  let repo: InMemoryReceptionRepo;

  beforeEach(() => {
    resetDefaultRepo();
    repo = new InMemoryReceptionRepo();
    seedDraft(repo);
  });

  it('正常路径：修订草稿成功并递增版本', () => {
    const res = handler(baseRequest(), { repo, clock: fixedClock });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('applied');
    expect(res.data.receiptId).toBe('R-1001');
    expect(res.data.version).toBe(2);
    expect(res.data.lines).toHaveLength(2);
    expect(res.data.lines[0]).toEqual({ lineNo: 1, skuId: 'SKU-A', qty: 20 });
    expect(res.data.remark).toBe('revised');
    expect(res.data.updatedAt).toBe('2024-01-01T00:00:00.000Z');

    const stored = repo.findDraft('R-1001');
    expect(stored?.version).toBe(2);
    expect(stored?.lines).toHaveLength(2);
  });

  it('参数非法：缺少 receiptId / lines 为空 / qty 非正数 均返回 INVALID_ARGUMENT', () => {
    const missingReceipt = handler(
      { idempotencyKey: 'k', expectedVersion: 1, lines: [{ lineNo: 1, skuId: 'S', qty: 1 }] },
      { repo, clock: fixedClock },
    );
    expect(missingReceipt.ok).toBe(false);
    if (!missingReceipt.ok) expect(missingReceipt.code).toBe('INVALID_ARGUMENT');

    const emptyLines = handler(baseRequest({ lines: [] }), { repo, clock: fixedClock });
    expect(emptyLines.ok).toBe(false);
    if (!emptyLines.ok) expect(emptyLines.code).toBe('INVALID_ARGUMENT');

    const badQty = handler(
      baseRequest({ lines: [{ lineNo: 1, skuId: 'SKU-A', qty: 0 }] }),
      { repo, clock: fixedClock },
    );
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) expect(badQty.code).toBe('INVALID_ARGUMENT');

    const dupLine = handler(
      baseRequest({
        lines: [
          { lineNo: 1, skuId: 'SKU-A', qty: 1 },
          { lineNo: 1, skuId: 'SKU-B', qty: 2 },
        ],
      }),
      { repo, clock: fixedClock },
    );
    expect(dupLine.ok).toBe(false);
    if (!dupLine.ok) expect(dupLine.code).toBe('INVALID_ARGUMENT');

    const direct = validateRequest(null);
    expect(direct.ok).toBe(false);
  });

  it('重复提交：相同 idempotencyKey 返回 replayed 且不重复递增版本', () => {
    const first = handler(baseRequest(), { repo, clock: fixedClock });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.resultKind).toBe('applied');
    expect(first.data.version).toBe(2);

    const second = handler(baseRequest(), { repo, clock: fixedClock });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.version).toBe(2);
    expect(repo.findDraft('R-1001')?.version).toBe(2);
  });

  it('重复提交：相同 idempotencyKey 但请求体不同返回 IDEMPOTENCY_MISMATCH', () => {
    const first = handler(baseRequest(), { repo, clock: fixedClock });
    expect(first.ok).toBe(true);

    const conflict = handler(
      baseRequest({ lines: [{ lineNo: 1, skuId: 'SKU-A', qty: 99 }] }),
      { repo, clock: fixedClock },
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('业务错误：草稿不存在返回 NOT_FOUND，版本不匹配返回 CONFLICT_STATE', () => {
    const notFound = handler(baseRequest({ receiptId: 'R-404' }), { repo, clock: fixedClock });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.code).toBe('NOT_FOUND');

    const stale = handler(baseRequest({ expectedVersion: 7 }), { repo, clock: fixedClock });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe('CONFLICT_STATE');
  });
});
