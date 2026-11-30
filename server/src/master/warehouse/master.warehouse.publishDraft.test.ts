import { describe, expect, it } from 'vitest';
import {
  InMemoryWarehouseDraftRepo,
  PublishDraftService,
  createPublishDraftHandler,
  handler,
  type PublishDraftRequest,
  type WarehouseDraftRecord,
} from './master.warehouse.publishDraft.handler.js';

function seedDraft(overrides: Partial<WarehouseDraftRecord> = {}): WarehouseDraftRecord {
  return {
    draftId: 'draft-1',
    warehouseCode: 'WH-001',
    name: 'Main Warehouse',
    status: 'DRAFT',
    version: 1,
    publishedAt: null,
    receiptId: null,
    ...overrides,
  };
}

function makeService(seed: WarehouseDraftRecord[] = [seedDraft()]): PublishDraftService {
  let counter = 0;
  const repo = new InMemoryWarehouseDraftRepo(seed);
  // PublishDraftService(repo, now?) 是位置参数；receiptId 由内部生成
  void counter;
  return new PublishDraftService(repo, () => new Date('2024-06-01T12:00:00.000Z'));
}

const validRequest: PublishDraftRequest = {
  draftId: 'draft-1',
  idempotencyKey: 'idem-1',
  operatorId: 'user-1',
};

describe('master.warehouse.publishDraft', () => {
  it('publishes a draft successfully', async () => {
    const service = makeService();
    const result = await service.publish(validRequest);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('PUBLISHED');
      expect(result.data.version).toBe(2);
      expect(result.data.publishedAt).toBe('2024-06-01T12:00:00.000Z');
      expect(result.data.idempotencyKey).toBe('idem-1');
    }
  });

  // 入参校验在 handler 层（Service.publish 不做校验，直接查库），
  // 所以"非法入参"必须通过 createPublishDraftHandler 走一遍。
  it('rejects invalid arguments', async () => {
    const fn = createPublishDraftHandler(new InMemoryWarehouseDraftRepo([seedDraft()]));
    const result = await fn({ idempotencyKey: 'idem-x' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on repeated submission', async () => {
    const service = makeService();
    const first = await service.publish(validRequest);
    const second = await service.publish(validRequest);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.receiptId).toBe(first.data.receiptId);
      expect(second.data.version).toBe(first.data.version);
    }
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const service = makeService();
    const result = await service.publish({ ...validRequest, draftId: 'missing' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DRAFT_NOT_FOUND');
    }
  });

  it('exposes a default handler that validates input', async () => {
    const result = await handler(null);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('createPublishDraftHandler wraps service and reports ALREADY_PUBLISHED', async () => {
    const repo = new InMemoryWarehouseDraftRepo([
      seedDraft({ status: 'PUBLISHED', version: 2, publishedAt: '2024-05-01T00:00:00.000Z' }),
    ]);
    const fn = createPublishDraftHandler(repo);
    const result = await fn(validRequest);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('ALREADY_PUBLISHED');
    }
  });
});
