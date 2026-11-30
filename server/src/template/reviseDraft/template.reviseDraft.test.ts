import { describe, expect, it } from 'vitest';

import {
  InMemoryTemplateDraftRepo,
  TemplateReviseDraftErrorCode,
  createReviseDraftHandler,
  type ReviseDraftDeps,
  type TemplateDraftRecord,
} from './template.reviseDraft.handler.js';

function makeDeps(seed?: TemplateDraftRecord[]): ReviseDraftDeps {
  const repo = new InMemoryTemplateDraftRepo();
  if (seed !== undefined) {
    for (const record of seed) {
      void repo.insert(record);
    }
  }
  let counter = 0;
  return {
    repo,
    newId: () => `new-draft-${++counter}`,
    now: () => '2024-01-01T00:00:00.000Z',
  };
}

const baseDraft: TemplateDraftRecord = {
  id: 'draft-1',
  templateId: 'tpl-1',
  tenantId: 'tenant-1',
  version: 1,
  status: 'draft',
  title: 'Original title',
  content: 'Original content',
  revisionOf: null,
  createdAt: '2023-12-01T00:00:00.000Z',
  updatedAt: '2023-12-01T00:00:00.000Z',
};

describe('template.reviseDraft', () => {
  it('正常路径：基于草稿生成新版本', async () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      draftId: 'draft-1',
      tenantId: 'tenant-1',
      idempotencyKey: 'idem-1',
      title: 'Revised title',
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe(201);
    expect(result.data).toBeDefined();
    const data = result.data!;
    expect(data.draftId).toBe('new-draft-1');
    expect(data.templateId).toBe('tpl-1');
    expect(data.version).toBe(2);
    expect(data.status).toBe('draft');
    expect(data.title).toBe('Revised title');
    expect(data.content).toBe('Original content');
    expect(data.revisionOf).toBe('draft-1');
    expect(data.idempotentReplay).toBe(false);
  });

  it('参数非法：缺少 draftId 返回 400 INVALID_ARGUMENT', async () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      tenantId: 'tenant-1',
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(TemplateReviseDraftErrorCode.INVALID_ARGUMENT);
  });

  it('参数非法：非对象入参返回 400', async () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler('not-an-object');

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error?.code).toBe(TemplateReviseDraftErrorCode.INVALID_ARGUMENT);
  });

  it('重复提交：同一 idempotencyKey 返回同一结果且不新增版本', async () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);

    const payload = {
      draftId: 'draft-1',
      tenantId: 'tenant-1',
      idempotencyKey: 'idem-dup',
    };

    const first = await handler(payload);
    const second = await handler(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.data?.draftId).toBe(first.data?.draftId);
    expect(second.data?.version).toBe(first.data?.version);
    expect(second.data?.idempotentReplay).toBe(true);
  });

  it('草稿不存在返回 404 NOT_FOUND', async () => {
    const deps = makeDeps([]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      draftId: 'missing',
      tenantId: 'tenant-1',
      idempotencyKey: 'idem-x',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(result.error?.code).toBe(TemplateReviseDraftErrorCode.NOT_FOUND);
  });

  it('已归档草稿不可修订返回 409 CONFLICT', async () => {
    const archived: TemplateDraftRecord = { ...baseDraft, id: 'draft-arch', status: 'archived' };
    const deps = makeDeps([archived]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      draftId: 'draft-arch',
      tenantId: 'tenant-1',
      idempotencyKey: 'idem-arch',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    expect(result.error?.code).toBe(TemplateReviseDraftErrorCode.CONFLICT);
  });
});
