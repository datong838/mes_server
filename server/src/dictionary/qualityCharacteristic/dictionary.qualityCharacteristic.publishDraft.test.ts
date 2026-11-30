import { describe, expect, it } from 'vitest';

import {
  InMemoryQualityCharacteristicRepo,
  PublishDraftService,
  createPublishDraftHandler,
  validatePublishDraftRequest,
  type QualityCharacteristicDraftRecord,
} from './dictionary.qualityCharacteristic.publishDraft.handler.js';

function makeDraft(overrides: Partial<QualityCharacteristicDraftRecord> = {}): QualityCharacteristicDraftRecord {
  return {
    id: 'qc-1',
    code: 'QC-001',
    name: '外观',
    status: 'draft',
    version: 0,
    publishedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeHandler(seed: QualityCharacteristicDraftRecord[] = [makeDraft()]) {
  const repo = new InMemoryQualityCharacteristicRepo(seed);
  let seq = 0;
  const service = new PublishDraftService({
    repo,
    clock: { now: () => new Date('2024-06-01T12:00:00.000Z') },
    generateReceiptId: () => `receipt-${++seq}`,
  });
  return { handler: createPublishDraftHandler({ service }), repo };
}

describe('dictionary.qualityCharacteristic.publishDraft', () => {
  it('正常路径：发布草稿并返回回执', async () => {
    const { handler, repo } = makeHandler();
    const res = await handler({ draftId: 'qc-1', idempotencyKey: 'idem-1', operatorId: 'u-1' });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.resultKind).toBe('published');
    expect(res.data.draftId).toBe('qc-1');
    expect(res.data.version).toBe(1);
    expect(res.data.publishedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(res.data.receiptId).toBe('receipt-1');

    const stored = await repo.findDraftById('qc-1');
    expect(stored?.status).toBe('published');
    expect(stored?.version).toBe(1);
  });

  it('参数非法：缺少必填字段返回 INVALID_ARGUMENT', async () => {
    const { handler } = makeHandler();
    const res = await handler({ draftId: '', operatorId: 'u-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_ARGUMENT');
    expect(res.error.details).toMatchObject({
      draftId: expect.any(String),
      idempotencyKey: expect.any(String),
    });

    const nonObject = validatePublishDraftRequest(null);
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) {
      expect(nonObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('重复提交：同一 idempotencyKey 返回同一回执且不重复发布', async () => {
    const { handler, repo } = makeHandler();
    const req = { draftId: 'qc-1', idempotencyKey: 'idem-dup', operatorId: 'u-1' };

    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.resultKind).toBe('published');
    expect(second.data.version).toBe(1);

    const stored = await repo.findDraftById('qc-1');
    expect(stored?.version).toBe(1);
  });

  it('草稿不存在返回 NOT_FOUND', async () => {
    const { handler } = makeHandler();
    const res = await handler({ draftId: 'missing', idempotencyKey: 'idem-x', operatorId: 'u-1' });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('NOT_FOUND');
  });

  it('幂等键被其他草稿占用返回 CONFLICT', async () => {
    const { handler } = makeHandler([makeDraft(), makeDraft({ id: 'qc-2', code: 'QC-002' })]);
    const first = await handler({ draftId: 'qc-1', idempotencyKey: 'idem-shared', operatorId: 'u-1' });
    expect(first.ok).toBe(true);

    const second = await handler({ draftId: 'qc-2', idempotencyKey: 'idem-shared', operatorId: 'u-1' });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('CONFLICT');
  });
});
