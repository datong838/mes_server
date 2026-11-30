import { describe, expect, it } from 'vitest';

import {
  InMemoryDatasetDraftRepo,
  createReviseDraftHandler,
  type DatasetDraftRecord,
  type ReviseDraftRequest,
} from './dataset.reviseDraft.handler.js';

const FIXED_NOW = new Date('2024-01-01T00:00:00.000Z');

function seedDraft(overrides: Partial<DatasetDraftRecord> = {}): DatasetDraftRecord {
  return {
    datasetId: 'ds-1',
    tenantId: 'tenant-1',
    status: 'draft',
    revision: 3,
    name: '原始名称',
    description: '原始描述',
    tags: ['a', 'b'],
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    tenantId: 'tenant-1',
    datasetId: 'ds-1',
    expectedRevision: 3,
    idempotencyKey: 'idem-1',
    patch: { name: '新名称' },
    ...overrides,
  };
}

function setup(record: DatasetDraftRecord = seedDraft()) {
  const repo = new InMemoryDatasetDraftRepo();
  repo.seed(record);
  const handler = createReviseDraftHandler({ repo, now: () => FIXED_NOW });
  return { repo, handler };
}

describe('dataset.reviseDraft handler', () => {
  it('正常路径：应用 patch 并递增 revision', async () => {
    const { repo, handler } = setup();

    const result = await handler(baseRequest({ patch: { name: '新名称', tags: ['x', 'y'] } }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.revision).toBe(4);
    expect(result.data.status).toBe('revising');
    expect(result.data.appliedFields).toEqual(['name', 'tags']);
    expect(result.data.updatedAt).toBe(FIXED_NOW.toISOString());
    expect(result.data.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant-1', 'ds-1');
    expect(stored?.name).toBe('新名称');
    expect(stored?.tags).toEqual(['x', 'y']);
    expect(stored?.revision).toBe(4);
  });

  it('参数非法：缺少 datasetId / patch 为空 / 未知字段 / revision 非整数', async () => {
    const { handler } = setup();

    const missingId = await handler({ ...baseRequest(), datasetId: '' });
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) expect(missingId.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler(baseRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.code).toBe('INVALID_ARGUMENT');

    const unknownField = await handler(
      baseRequest({ patch: { name: 'ok', owner: 'x' } as unknown as ReviseDraftRequest['patch'] }),
    );
    expect(unknownField.ok).toBe(false);
    if (!unknownField.ok) expect(unknownField.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler(
      baseRequest({ expectedRevision: 1.5 as unknown as number }),
    );
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) expect(badRevision.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 返回首次结果且不重复递增', async () => {
    const { repo, handler } = setup();
    const req = baseRequest({ patch: { description: '新描述' } });

    const first = await handler(req);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(req);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.revision).toBe(first.data.revision);

    const stored = await repo.findById('tenant-1', 'ds-1');
    expect(stored?.revision).toBe(4);
    expect(stored?.description).toBe('新描述');
  });

  it('幂等键复用但载荷不同：返回 IDEMPOTENCY_MISMATCH', async () => {
    const { handler } = setup();

    const first = await handler(baseRequest({ patch: { name: 'A' } }));
    expect(first.ok).toBe(true);

    const second = await handler(baseRequest({ patch: { name: 'B' } }));
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('revision 冲突与状态非法：返回对应错误码', async () => {
    const { handler } = setup();

    const conflict = await handler(baseRequest({ expectedRevision: 99 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('CONFLICT_REVISION');

    const { handler: publishedHandler } = setup(seedDraft({ status: 'published' }));
    const invalidState = await publishedHandler(baseRequest());
    expect(invalidState.ok).toBe(false);
    if (!invalidState.ok) expect(invalidState.code).toBe('INVALID_STATE');

    const { handler: emptyHandler } = setup(seedDraft({ datasetId: 'other' }));
    const notFound = await emptyHandler(baseRequest());
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.code).toBe('NOT_FOUND');
  });
});
