import { describe, it, expect, beforeEach } from 'vitest';
import {
  revisePlanDraft,
  type PlanDraftRecord,
  type RevisePlanDraftDeps,
  type RevisePlanDraftRepo,
} from './improvement.revisePlanDraft.handler.js';

class InMemoryRepo implements RevisePlanDraftRepo {
  drafts = new Map<string, PlanDraftRecord>();
  idempotency = new Map<string, PlanDraftRecord>();

  async findByIdempotencyKey(key: string): Promise<PlanDraftRecord | null> {
    return this.idempotency.get(key) ?? null;
  }

  async findDraft(planId: string, draftId: string): Promise<PlanDraftRecord | null> {
    return this.drafts.get(`${planId}:${draftId}`) ?? null;
  }

  async saveRevision(record: PlanDraftRecord, idempotencyKey: string): Promise<void> {
    this.drafts.set(`${record.planId}:${record.draftId}`, record);
    this.idempotency.set(idempotencyKey, record);
  }
}

function seed(repo: InMemoryRepo): void {
  repo.drafts.set('plan-1:draft-1', {
    planId: 'plan-1',
    draftId: 'draft-1',
    revision: 1,
    version: 3,
    title: '初始标题',
    content: '初始内容',
    actorId: 'user-0',
    revisedAt: '2024-01-01T00:00:00.000Z',
  });
}

function makeDeps(repo: InMemoryRepo): RevisePlanDraftDeps {
  return {
    repo,
    newId: () => 'fixed-id',
    now: () => new Date('2024-06-01T12:00:00.000Z'),
  };
}

function validRequest(): Record<string, unknown> {
  return {
    planId: 'plan-1',
    draftId: 'draft-1',
    revision: 2,
    expectedVersion: 3,
    actorId: 'user-1',
    idempotencyKey: 'idem-1',
    title: '新标题',
    content: '新内容',
  };
}

describe('improvement.revisePlanDraft', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
    seed(repo);
  });

  it('正常路径：修订草稿成功并递增版本', async () => {
    const result = await revisePlanDraft(validRequest(), makeDeps(repo));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.idempotentReplay).toBe(false);
    expect(result.data.draft.revision).toBe(2);
    expect(result.data.draft.version).toBe(4);
    expect(result.data.draft.title).toBe('新标题');
    expect(result.data.draft.content).toBe('新内容');
    expect(result.data.draft.actorId).toBe('user-1');
    expect(result.data.draft.revisedAt).toBe('2024-06-01T12:00:00.000Z');
  });

  it('参数非法：缺少 planId 返回 INVALID_ARGUMENT', async () => {
    const bad = validRequest();
    delete bad.planId;
    const result = await revisePlanDraft(bad, makeDeps(repo));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：revision 非正整数返回 INVALID_ARGUMENT', async () => {
    const bad = { ...validRequest(), revision: 0 };
    const result = await revisePlanDraft(bad, makeDeps(repo));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 返回幂等重放', async () => {
    const first = await revisePlanDraft(validRequest(), makeDeps(repo));
    expect(first.ok).toBe(true);
    const second = await revisePlanDraft(validRequest(), makeDeps(repo));
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.draft.revision).toBe(2);
    expect(second.data.draft.version).toBe(4);
  });

  it('版本冲突：expectedVersion 不匹配返回 CONFLICT', async () => {
    const bad = { ...validRequest(), expectedVersion: 99 };
    const result = await revisePlanDraft(bad, makeDeps(repo));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('CONFLICT');
  });

  it('草稿不存在：返回 NOT_FOUND', async () => {
    const bad = { ...validRequest(), draftId: 'missing' };
    const result = await revisePlanDraft(bad, makeDeps(repo));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });
});
