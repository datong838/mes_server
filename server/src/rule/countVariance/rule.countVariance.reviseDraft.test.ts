import { describe, it, expect, beforeEach } from 'vitest';
import {
  reviseDraft,
  createInMemoryRepo,
  ErrorCodes,
  type ReviseDraftRepo,
  type DraftRecord,
} from './rule.countVariance.reviseDraft.handler.js';

function seedDraft(repo: ReviseDraftRepo, overrides: Partial<DraftRecord> = {}): DraftRecord {
  const draft: DraftRecord = {
    draftId: 'draft-1',
    version: 1,
    varianceThreshold: 0.05,
    remark: 'initial',
    status: 'draft',
    updatedBy: 'creator',
    ...overrides,
  };
  repo.saveDraft(draft);
  return draft;
}

describe('rule.countVariance.reviseDraft', () => {
  let repo: ReviseDraftRepo;

  beforeEach(() => {
    repo = createInMemoryRepo();
  });

  it('正常路径：修订草稿成功并递增版本', () => {
    seedDraft(repo);
    const resp = reviseDraft(
      {
        draftId: 'draft-1',
        idempotencyKey: 'idem-1',
        expectedVersion: 1,
        varianceThreshold: 0.1,
        remark: 'revised',
        operatorId: 'user-1',
      },
      repo,
    );
    expect(resp.resultKind).toBe('revised');
    expect(resp.draftId).toBe('draft-1');
    expect(resp.version).toBe(2);
    expect(resp.receiptId).toBeTruthy();
    const stored = repo.findDraft('draft-1');
    expect(stored?.varianceThreshold).toBe(0.1);
    expect(stored?.remark).toBe('revised');
    expect(stored?.updatedBy).toBe('user-1');
  });

  it('参数非法：缺少 draftId 返回 INVALID_ARGUMENT', () => {
    const resp = reviseDraft(
      { idempotencyKey: 'idem-2', expectedVersion: 1, operatorId: 'user-1' },
      repo,
    );
    expect(resp.resultKind).toBe('rejected');
    expect(resp.errorCode).toBe(ErrorCodes.INVALID_ARGUMENT);
  });

  it('参数非法：varianceThreshold 为负数被拒绝', () => {
    seedDraft(repo);
    const resp = reviseDraft(
      {
        draftId: 'draft-1',
        idempotencyKey: 'idem-3',
        expectedVersion: 1,
        varianceThreshold: -1,
        operatorId: 'user-1',
      },
      repo,
    );
    expect(resp.resultKind).toBe('rejected');
    expect(resp.errorCode).toBe(ErrorCodes.INVALID_ARGUMENT);
  });

  it('重复提交：相同 idempotencyKey 返回同一回执且不重复修订', () => {
    seedDraft(repo);
    const req = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      expectedVersion: 1,
      varianceThreshold: 0.2,
      operatorId: 'user-1',
    };
    const first = reviseDraft(req, repo);
    const second = reviseDraft(req, repo);
    expect(first.resultKind).toBe('revised');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);
    expect(repo.findDraft('draft-1')?.version).toBe(2);
  });

  it('版本冲突：expectedVersion 不匹配返回 VERSION_CONFLICT', () => {
    seedDraft(repo);
    const resp = reviseDraft(
      {
        draftId: 'draft-1',
        idempotencyKey: 'idem-conflict',
        expectedVersion: 99,
        operatorId: 'user-1',
      },
      repo,
    );
    expect(resp.resultKind).toBe('rejected');
    expect(resp.errorCode).toBe(ErrorCodes.VERSION_CONFLICT);
  });

  it('草稿不存在：返回 DRAFT_NOT_FOUND', () => {
    const resp = reviseDraft(
      {
        draftId: 'missing',
        idempotencyKey: 'idem-missing',
        expectedVersion: 1,
        operatorId: 'user-1',
      },
      repo,
    );
    expect(resp.resultKind).toBe('rejected');
    expect(resp.errorCode).toBe(ErrorCodes.DRAFT_NOT_FOUND);
  });
});
