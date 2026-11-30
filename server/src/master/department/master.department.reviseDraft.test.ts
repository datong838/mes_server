import { describe, expect, it } from 'vitest';
import {
  handler,
  InMemoryDepartmentDraftRepo,
  type DepartmentDraft,
  type ReviseDraftRequest,
} from './master.department.reviseDraft.handler.js';

const TENANT = 'tenant-1';

function seedDraft(repo: InMemoryDepartmentDraftRepo): DepartmentDraft {
  const draft: DepartmentDraft = {
    draftId: 'draft-1',
    tenantId: TENANT,
    name: '研发部',
    parentId: null,
    leaderId: null,
    sortOrder: 1,
    remark: null,
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
  repo.seed(draft);
  return draft;
}

function makeDeps(): { repo: InMemoryDepartmentDraftRepo; newId: () => string; now: () => Date } {
  const repo = new InMemoryDepartmentDraftRepo();
  seedDraft(repo);
  let seq = 0;
  return {
    repo,
    newId: () => `receipt-${++seq}`,
    now: () => new Date('2024-02-02T10:00:00.000Z'),
  };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    name: '研发中心',
    version: 1,
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('master.department.reviseDraft', () => {
  it('正常路径：修订草稿并返回回执', async () => {
    const deps = makeDeps();
    const res = await handler(TENANT, baseRequest(), deps);

    expect(res.ok).toBe(true);
    expect(res.data).toBeDefined();
    expect(res.data?.resultKind).toBe('revised');
    expect(res.data?.draftId).toBe('draft-1');
    expect(res.data?.version).toBe(2);
    expect(res.data?.receiptId).toBe('receipt-1');
    expect(res.data?.idempotencyKey).toBe('idem-1');

    const saved = await deps.repo.findById(TENANT, 'draft-1');
    expect(saved?.name).toBe('研发中心');
    expect(saved?.version).toBe(2);
  });

  it('参数非法：缺少 draftId 返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await handler(TENANT, baseRequest({ draftId: '' }), deps);

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：version 非正整数返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await handler(TENANT, baseRequest({ version: 0 }), deps);

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('参数非法：没有任何修订字段返回 INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const res = await handler(
      TENANT,
      { draftId: 'draft-1', version: 1, idempotencyKey: 'idem-x' },
      deps,
    );

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 返回同一回执且不重复修订', async () => {
    const deps = makeDeps();
    const req = baseRequest();
    const first = await handler(TENANT, req, deps);
    const second = await handler(TENANT, req, deps);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.data?.receiptId).toBe(first.data?.receiptId);
    expect(second.data?.version).toBe(first.data?.version);

    const saved = await deps.repo.findById(TENANT, 'draft-1');
    expect(saved?.version).toBe(2);
  });

  it('版本冲突：version 不匹配返回 VERSION_CONFLICT', async () => {
    const deps = makeDeps();
    const res = await handler(TENANT, baseRequest({ version: 99 }), deps);

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('VERSION_CONFLICT');
  });

  it('草稿不存在：返回 DRAFT_NOT_FOUND', async () => {
    const deps = makeDeps();
    const res = await handler(TENANT, baseRequest({ draftId: 'missing' }), deps);

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('DRAFT_NOT_FOUND');
  });
});
