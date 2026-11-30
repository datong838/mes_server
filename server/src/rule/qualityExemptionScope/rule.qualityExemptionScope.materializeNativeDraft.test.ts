import { describe, it, expect } from 'vitest';
import {
  handler,
  createInMemoryRepo,
  type MaterializeNativeDraftRequest,
} from './rule.qualityExemptionScope.materializeNativeDraft.handler.js';

function seedRepo() {
  return createInMemoryRepo([
    {
      draftId: 'draft-1',
      nativeType: 'qualityExemptionScope',
      payload: { scope: 'A' },
    },
  ]);
}

const fixedNow = () => new Date('2024-01-01T00:00:00.000Z');

function validReq(overrides: Partial<MaterializeNativeDraftRequest> = {}): MaterializeNativeDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    nativeType: 'qualityExemptionScope',
    payload: { scope: 'A' },
    ...overrides,
  };
}

describe('rule.qualityExemptionScope.materializeNativeDraft', () => {
  it('正常路径：物化草稿返回 materialized 回执', () => {
    const repo = seedRepo();
    const res = handler(validReq(), repo, fixedNow);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('materialized');
    expect(res.data.draftId).toBe('draft-1');
    expect(res.data.nativeType).toBe('qualityExemptionScope');
    expect(res.data.idempotencyKey).toBe('idem-1');
    expect(res.data.receiptId.length).toBeGreaterThan(0);
    expect(res.data.materializedAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('参数非法：缺少 draftId 返回 INVALID_ARGUMENT', () => {
    const repo = seedRepo();
    const res = handler({ idempotencyKey: 'idem-1', nativeType: 'qualityExemptionScope' }, repo, fixedNow);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：payload 非对象返回 INVALID_ARGUMENT', () => {
    const repo = seedRepo();
    const res = handler(
      { draftId: 'draft-1', idempotencyKey: 'idem-1', nativeType: 'qualityExemptionScope', payload: [1, 2] },
      repo,
      fixedNow,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同幂等键返回 replayed 且 receiptId 一致', () => {
    const repo = seedRepo();
    const first = handler(validReq(), repo, fixedNow);
    const second = handler(validReq(), repo, fixedNow);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.data.resultKind).toBe('materialized');
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
  });

  it('重复提交：相同幂等键但请求不同返回 IDEMPOTENCY_CONFLICT', () => {
    const repo = seedRepo();
    const first = handler(validReq(), repo, fixedNow);
    expect(first.ok).toBe(true);
    const conflict = handler(validReq({ payload: { scope: 'B' } }), repo, fixedNow);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('草稿不存在返回 DRAFT_NOT_FOUND', () => {
    const repo = seedRepo();
    const res = handler(validReq({ draftId: 'missing' }), repo, fixedNow);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('DRAFT_NOT_FOUND');
  });
});
