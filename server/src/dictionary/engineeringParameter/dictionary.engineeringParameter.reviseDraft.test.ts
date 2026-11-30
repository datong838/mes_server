import { describe, expect, it } from 'vitest';
import {
  createInMemoryRepo,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftRequest,
} from './dictionary.engineeringParameter.reviseDraft.handler.js';

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-1',
    revision: 1,
    name: '额定电压',
    code: 'RATED_VOLTAGE',
    unit: 'V',
    dataType: 'number',
    description: '设备额定电压',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedRevision: 1,
    operatorId: 'user-1',
    patch: { unit: 'kV' },
    ...overrides,
  };
}

function makeHandler() {
  const repo = createInMemoryRepo();
  repo.seedDraft(seedDraft());
  let seq = 0;
  const handler = createReviseDraftHandler({
    repo,
    newId: () => `receipt-${++seq}`,
    now: () => new Date('2024-02-02T00:00:00.000Z'),
  });
  return { repo, handler };
}

describe('dictionary.engineeringParameter.reviseDraft', () => {
  it('正常路径：修订草稿并递增版本号', async () => {
    const { repo, handler } = makeHandler();
    const res = await handler(baseRequest());

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('revised');
    expect(res.data.revision).toBe(2);
    expect(res.data.draftId).toBe('draft-1');
    expect(res.data.idempotencyKey).toBe('idem-1');
    expect(res.data.receiptId).toBe('receipt-1');
    expect(res.data.updatedAt).toBe('2024-02-02T00:00:00.000Z');

    const stored = repo.getDraft('draft-1');
    expect(stored?.unit).toBe('kV');
    expect(stored?.revision).toBe(2);
  });

  it('参数非法：缺少 draftId / patch 为空 / expectedRevision 非整数', async () => {
    const { handler } = makeHandler();

    const missing = await handler({ idempotencyKey: 'k', expectedRevision: 1, operatorId: 'u', patch: { unit: 'kV' } });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler(baseRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('EMPTY_PATCH');

    const badRevision = await handler({ ...baseRequest(), expectedRevision: 1.5 });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const badType = await handler({ ...baseRequest(), patch: { dataType: 'date' } });
    expect(badType.ok).toBe(false);
    if (!badType.ok) expect(badType.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：同一 idempotencyKey 返回首次回执且不重复递增版本', async () => {
    const { repo, handler } = makeHandler();
    const first = await handler(baseRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(baseRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.revision).toBe(first.data.revision);
    expect(second.data.resultKind).toBe(first.data.resultKind);
    expect(repo.getDraft('draft-1')?.revision).toBe(2);
  });

  it('版本冲突与草稿不存在返回对应错误码', async () => {
    const { handler } = makeHandler();

    const conflict = await handler(baseRequest({ expectedRevision: 9 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('REVISION_CONFLICT');

    const notFound = await handler(baseRequest({ draftId: 'missing' }));
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe('DRAFT_NOT_FOUND');
  });
});
