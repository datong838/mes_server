import { describe, expect, it } from 'vitest';
import {
  createSubmitRevisionHandler,
  type HandlerDeps,
  type SubmitRevisionInput,
  type WikiRevisionRecord,
} from './wiki.submitRevision.handler.js';

const FIXED_NOW = new Date('2024-05-06T07:08:09.123Z');
const REV_ID = 'rev-1';
const AUTHOR = 'user-a';

/**
 * 2026-11-30 重写：原测试 import 的是 handleSubmitRevision /
 * validateSubmitRevisionRequest / WikiSubmitRevisionRequest / WikiSubmitRevisionResponse，
 * 实现里只有 createSubmitRevisionHandler + SubmitRevisionInput/Result，
 * 类型 11 处报错。现按真实契约重写。
 */
function seedRecord(overrides: Partial<WikiRevisionRecord> = {}): WikiRevisionRecord {
  return {
    id: REV_ID,
    wikiId: 'wiki-1',
    authorId: AUTHOR,
    title: '退货流程说明',
    content: '正文',
    status: 'draft',
    revisionNo: 3,
    submittedAt: null,
    createdAt: '2024-05-01T00:00:00.000Z',
    updatedAt: '2024-05-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed?: WikiRevisionRecord) {
  let current = seed ? { ...seed } : null;
  const deps: HandlerDeps = {
    repo: {
      async findById(revisionId: string) {
        return current && current.id === revisionId ? { ...current } : null;
      },
      async updateStatus(params) {
        if (!current) return null;
        if (current.status !== params.fromStatus) return null;
        if (params.expectedRevisionNo !== undefined
            && current.revisionNo !== params.expectedRevisionNo) return null;
        current = {
          ...current,
          status: params.toStatus,
          submittedAt: params.submittedAt,
          updatedAt: params.submittedAt,
        };
        return { ...current };
      },
    },
    clock: { now: () => FIXED_NOW },
    idGenerator: { next: () => 'audit-1' },
  };
  return { deps, handler: createSubmitRevisionHandler(deps) };
}

function req(overrides: Partial<SubmitRevisionInput> = {}): SubmitRevisionInput {
  return { revisionId: REV_ID, actorId: AUTHOR, ...overrides };
}

describe('wiki.submitRevision', () => {
  it('提交成功：status draft→submitted，返回 previousStatus 与 submittedAt', async () => {
    const { handler } = makeDeps(seedRecord());
    const res = await handler(req());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.previousStatus).toBe('draft');
    expect(res.data.revision.status).toBe('submitted');
    expect(res.data.revision.submittedAt).toBe(FIXED_NOW.toISOString());
    expect(res.data.submittedAt).toBe(FIXED_NOW.toISOString());
  });

  it('参数非法：缺 revisionId → INVALID_INPUT', async () => {
    const { handler } = makeDeps(seedRecord());
    // handler 入参类型是 SubmitRevisionInput，缺字段的场景刻意越界调用
    const res = await handler({ actorId: AUTHOR } as unknown as SubmitRevisionInput);

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_INPUT');
  });

  it('修订不存在 → REVISION_NOT_FOUND', async () => {
    const { handler } = makeDeps();
    const res = await handler(req());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('REVISION_NOT_FOUND');
  });

  it('非作者提交 → FORBIDDEN', async () => {
    const { handler } = makeDeps(seedRecord());
    const res = await handler(req({ actorId: 'someone-else' }));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('FORBIDDEN');
  });

  it('已提交过的修订再提交 → INVALID_STATUS_TRANSITION', async () => {
    const { handler } = makeDeps(seedRecord({ status: 'submitted', submittedAt: '2024-04-01T00:00:00.000Z' }));
    const res = await handler(req());

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_STATUS_TRANSITION');
  });

  it('乐观锁：expectedRevisionNo 不符 → REVISION_CONFLICT', async () => {
    const { handler } = makeDeps(seedRecord({ revisionNo: 3 }));
    const res = await handler(req({ expectedRevisionNo: 9 }));

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('REVISION_CONFLICT');
  });
});
