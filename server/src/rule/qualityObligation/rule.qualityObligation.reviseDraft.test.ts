import { describe, expect, it } from 'vitest';
import {
  createHandler,
  ErrorCodes,
  InMemoryDraftRepo,
  InMemoryIdempotencyRepo,
  type QualityObligationDraft,
  type ReviseDraftRequest,
} from './rule.qualityObligation.reviseDraft.handler.js';

function seedDraft(repo: InMemoryDraftRepo, overrides: Partial<QualityObligationDraft> = {}): QualityObligationDraft {
  const draft: QualityObligationDraft = {
    draftId: 'draft-1',
    title: '原始标题',
    description: '原始描述',
    obligationType: 'safety',
    severity: 'medium',
    effectiveFrom: '2024-01-01T00:00:00.000Z',
    effectiveTo: null,
    version: 1,
    status: 'draft',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
  repo.save(draft);
  return draft;
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 1,
    patch: { title: '修订后标题' },
    operatorId: 'user-1',
    ...overrides,
  };
}

function setup() {
  const draftRepo = new InMemoryDraftRepo();
  const idempotencyRepo = new InMemoryIdempotencyRepo();
  let seq = 0;
  const handler = createHandler({
    draftRepo,
    idempotencyRepo,
    now: () => new Date('2024-02-01T00:00:00.000Z'),
    newReceiptId: () => `receipt-${++seq}`,
  });
  return { draftRepo, idempotencyRepo, handler };
}

describe('rule.qualityObligation.reviseDraft', () => {
  it('正常路径：修订草稿成功并递增版本', () => {
    const { draftRepo, handler } = setup();
    seedDraft(draftRepo);

    const resp = handler(baseRequest({ patch: { title: '新标题', severity: 'high' } }));

    expect(resp.ok).toBe(true);
    expect(resp.code).toBe('OK');
    expect(resp.resultKind).toBe('revised');
    expect(resp.receiptId).toBe('receipt-1');
    expect(resp.idempotencyKey).toBe('idem-1');
    expect(resp.version).toBe(2);

    const stored = draftRepo.findById('draft-1');
    expect(stored?.title).toBe('新标题');
    expect(stored?.severity).toBe('high');
    expect(stored?.version).toBe(2);
    expect(stored?.status).toBe('revised');
  });

  it('参数非法：缺少 idempotencyKey 返回 INVALID_ARGUMENT', () => {
    const { draftRepo, handler } = setup();
    seedDraft(draftRepo);

    const resp = handler({ draftId: 'draft-1', expectedVersion: 1, patch: { title: 'x' }, operatorId: 'u' });

    expect(resp.ok).toBe(false);
    expect(resp.code).toBe(ErrorCodes.INVALID_ARGUMENT);
  });

  it('参数非法：空 patch 返回 EMPTY_PATCH', () => {
    const { draftRepo, handler } = setup();
    seedDraft(draftRepo);

    const resp = handler(baseRequest({ patch: {} }));

    expect(resp.ok).toBe(false);
    expect(resp.code).toBe(ErrorCodes.EMPTY_PATCH);
  });

  it('参数非法：版本不匹配返回 VERSION_CONFLICT', () => {
    const { draftRepo, handler } = setup();
    seedDraft(draftRepo);

    const resp = handler(baseRequest({ expectedVersion: 99 }));

    expect(resp.ok).toBe(false);
    expect(resp.code).toBe(ErrorCodes.VERSION_CONFLICT);
  });

  it('重复提交：相同 idempotencyKey 与相同请求回放同一回执', () => {
    const { draftRepo, handler } = setup();
    seedDraft(draftRepo);

    const first = handler(baseRequest());
    const second = handler(baseRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);
    expect(draftRepo.findById('draft-1')?.version).toBe(2);
  });

  it('重复提交：相同 idempotencyKey 但请求不同返回 IDEMPOTENCY_CONFLICT', () => {
    const { draftRepo, handler } = setup();
    seedDraft(draftRepo);

    const first = handler(baseRequest());
    const second = handler(baseRequest({ patch: { title: '另一个标题' } }));

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(second.code).toBe(ErrorCodes.IDEMPOTENCY_CONFLICT);
  });
});
