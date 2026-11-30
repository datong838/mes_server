import { describe, expect, it } from 'vitest';
import {
  InMemoryDraftRepo,
  handler,
  type QualityConcessionDraft,
} from './rule.qualityConcession.reviseDraft.handler.js';

const DRAFT_ID = 'draft-1';

/**
 * 2026-11-30 重写：原测试用的是另一套接口（title/description/revision/status、
 * repo.saveDraft/getDraft、期望 {ok,data}），与本 handler 的
 *   QualityConcessionDraft{reason,quantity,partnerCode,productCode,remark,version}
 *   DraftRepo{findById,save,findIdempotency,saveIdempotency}
 *   HandlerResult = {ok,value} | {ok,error}
 * 对不上——类型检查 27 处报错、运行也跑不通。现按真实契约重写。
 */
function seed(): QualityConcessionDraft {
  return {
    draftId: DRAFT_ID,
    reason: '客户投诉外观瑕疵',
    quantity: 10,
    partnerCode: 'CUST-001',
    productCode: 'PROD-001',
    remark: '初始备注',
    version: 1,
    updatedAt: '2024-05-01T00:00:00.000Z',
  };
}

function makeRepo(withDraft = true) {
  return new InMemoryDraftRepo(withDraft ? [seed()] : []);
}

// 注意：validateRequest 要求"至少提供一个要修订的字段"（hasAnyChange），
// 所以默认带一个 reason，否则会先报 INVALID_ARGUMENT。
function req(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { draftId: DRAFT_ID, idempotencyKey: 'idem-1', reason: '常规修订', ...overrides };
}

describe('rule.qualityConcession.reviseDraft', () => {
  it('修订成功：version +1、resultKind=revised、传入字段被更新', () => {
    const repo = makeRepo();
    const res = handler(req({ reason: '改为让步接收', quantity: 5 }), repo);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.resultKind).toBe('revised');
    expect(res.value.draftId).toBe(DRAFT_ID);
    expect(res.value.version).toBe(2);
    expect(res.value.idempotencyKey).toBe('idem-1');

    const stored = repo.findById(DRAFT_ID);
    expect(stored?.version).toBe(2);
    expect(stored?.reason).toBe('改为让步接收');
    expect(stored?.quantity).toBe(5);
    // 没传的字段保持原值
    expect(stored?.partnerCode).toBe('CUST-001');
    expect(stored?.productCode).toBe('PROD-001');
    expect(stored?.remark).toBe('初始备注');
  });

  it('校验失败：缺 draftId → INVALID_ARGUMENT', () => {
    const res = handler({ idempotencyKey: 'idem-1' }, makeRepo());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.message).toContain('draftId');
  });

  it('校验失败：quantity 非正 → INVALID_ARGUMENT', () => {
    const res = handler(req({ quantity: 0 }), makeRepo());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.message).toContain('quantity');
  });

  it('草稿不存在 → NOT_FOUND', () => {
    const res = handler(req(), makeRepo(false));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('NOT_FOUND');
  });

  it('版本冲突：expectedVersion 与当前不符 → VERSION_CONFLICT', () => {
    const res = handler(req({ expectedVersion: 99 }), makeRepo());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('VERSION_CONFLICT');
    expect(res.error.details).toMatchObject({ expectedVersion: 99, actualVersion: 1 });
  });

  it('expectedVersion 一致时照常修订', () => {
    const res = handler(req({ expectedVersion: 1 }), makeRepo());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.version).toBe(2);
  });

  it('幂等重放：同 key 同 draftId → resultKind=replayed，草稿不再 +1', () => {
    const repo = makeRepo();

    const first = handler(req({ reason: '第一次' }), repo);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.version).toBe(2);

    const second = handler(req({ reason: '第一次' }), repo);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('replayed');
    expect(second.value.version).toBe(2);
    expect(repo.findById(DRAFT_ID)?.version).toBe(2);
  });

  it('幂等冲突：同 key 不同 draftId → IDEMPOTENCY_CONFLICT', () => {
    const repo = new InMemoryDraftRepo([seed(), { ...seed(), draftId: 'draft-2' }]);

    const first = handler(req(), repo);
    expect(first.ok).toBe(true);

    const res = handler(
      { draftId: 'draft-2', idempotencyKey: 'idem-1', reason: '换个草稿' },
      repo,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
