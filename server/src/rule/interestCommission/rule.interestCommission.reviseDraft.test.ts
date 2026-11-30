import { describe, it, expect } from 'vitest';
import {
  handler,
  createInMemoryDraftRepo,
  createInMemoryIdempotencyRepo,
  isHandlerError,
  type HandlerDeps,
  type InterestCommissionDraftRecord,
  type ReviseDraftRequest,
} from './rule.interestCommission.reviseDraft.handler.js';

function seedRecord(overrides: Partial<InterestCommissionDraftRecord> = {}): InterestCommissionDraftRecord {
  return {
    draftId: 'draft-1',
    version: 1,
    status: 'draft',
    rule: {
      name: '默认利息佣金规则',
      accrualMethod: 'simple',
      annualRateBp: 350,
      period: 'monthly',
      effectiveFrom: '2024-01-01',
      effectiveTo: null,
      remark: '',
    },
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed: InterestCommissionDraftRecord[] = [seedRecord()]): HandlerDeps {
  let counter = 0;
  return {
    draftRepo: createInMemoryDraftRepo(seed),
    idempotencyRepo: createInMemoryIdempotencyRepo(),
    newId: () => `receipt-${++counter}`,
    now: () => new Date('2024-06-01T12:00:00.000Z'),
  };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 1,
    patch: { annualRateBp: 420, remark: '调整利率' },
    operator: 'alice',
    ...overrides,
  };
}

describe('rule.interestCommission.reviseDraft', () => {
  it('正常路径：修订草稿并递增版本', async () => {
    const deps = makeDeps();
    const res = await handler(baseRequest(), deps);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('revised');
    expect(res.data.version).toBe(2);
    expect(res.data.draftId).toBe('draft-1');
    expect(res.data.idempotencyKey).toBe('idem-1');
    expect(res.data.receiptId).toBe('receipt-1');

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.version).toBe(2);
    expect(stored?.rule.annualRateBp).toBe(420);
    expect(stored?.rule.remark).toBe('调整利率');
  });

  it('参数非法：缺少 draftId 返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await handler(baseRequest({ draftId: '' }), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(isHandlerError(res.error)).toBe(true);
    expect(res.error.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：annualRateBp 越界返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await handler(baseRequest({ patch: { annualRateBp: -1 } }), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：同一 idempotencyKey 返回首次回执且不重复递增版本', async () => {
    const deps = makeDeps();
    const first = await handler(baseRequest(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(baseRequest(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('版本冲突：expectedVersion 不匹配返回 VERSION_CONFLICT', async () => {
    const deps = makeDeps();
    const res = await handler(baseRequest({ expectedVersion: 5 }), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('VERSION_CONFLICT');
  });

  it('草稿不存在：返回 DRAFT_NOT_FOUND', async () => {
    const deps = makeDeps([]);
    const res = await handler(baseRequest(), deps);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('DRAFT_NOT_FOUND');
  });
});
