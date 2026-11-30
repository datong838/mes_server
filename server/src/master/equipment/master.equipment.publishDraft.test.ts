import { describe, expect, it } from 'vitest';
import {
  InMemoryEquipmentDraftRepo,
  PublishDraftService,
  createPublishDraftHandler,
  validatePublishDraftRequest,
  type DraftRecord,
  type ErrorResponse,
  type PublishDraftResponse,
} from './master.equipment.publishDraft.handler.js';

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    id: 'draft-1',
    equipmentCode: 'EQ-001',
    name: 'CNC Machine',
    status: 'draft',
    version: 0,
    publishedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function fixedDeps(seed: DraftRecord[] = [seedDraft()]) {
  let counter = 0;
  return {
    repo: new InMemoryEquipmentDraftRepo(seed),
    now: () => new Date('2024-06-01T12:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  };
}

describe('validatePublishDraftRequest', () => {
  it('accepts a valid request', () => {
    const result = validatePublishDraftRequest({
      draftId: 'draft-1',
      idempotencyKey: 'key-1',
      operator: 'alice',
    });
    expect((result as { ok?: unknown }).ok).toBeUndefined();
    expect((result as { draftId: string }).draftId).toBe('draft-1');
  });

  it('rejects non-object input', () => {
    const result = validatePublishDraftRequest(null);
    expect((result as ErrorResponse).ok).toBe(false);
    expect((result as ErrorResponse).error.code).toBe('INVALID_REQUEST');
  });

  it('rejects missing idempotencyKey', () => {
    const result = validatePublishDraftRequest({ draftId: 'draft-1' });
    expect((result as ErrorResponse).ok).toBe(false);
    expect((result as ErrorResponse).error.code).toBe('INVALID_REQUEST');
  });
});

describe('PublishDraftService', () => {
  it('publishes a draft and returns a receipt', async () => {
    const deps = fixedDeps();
    const service = new PublishDraftService(deps);
    const res = await service.publish({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(res.ok).toBe(true);
    const data = (res as PublishDraftResponse).data;
    expect(data.resultKind).toBe('published');
    expect(data.version).toBe(1);
    expect(data.publishedAt).toBe('2024-06-01T12:00:00.000Z');
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const deps = fixedDeps();
    const service = new PublishDraftService(deps);
    const res = await service.publish({ draftId: 'missing', idempotencyKey: 'key-1' });
    expect(res.ok).toBe(false);
    expect((res as ErrorResponse).error.code).toBe('DRAFT_NOT_FOUND');
  });

  it('rejects archived drafts', async () => {
    const deps = fixedDeps([seedDraft({ status: 'archived' })]);
    const service = new PublishDraftService(deps);
    const res = await service.publish({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(res.ok).toBe(false);
    expect((res as ErrorResponse).error.code).toBe('DRAFT_ARCHIVED');
  });
});

describe('createPublishDraftHandler', () => {
  it('handles a valid publish request', async () => {
    const handler = createPublishDraftHandler(fixedDeps());
    const res = await handler({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(res.ok).toBe(true);
    expect((res as PublishDraftResponse).data.draftId).toBe('draft-1');
  });

  it('returns INVALID_REQUEST for bad payload', async () => {
    const handler = createPublishDraftHandler(fixedDeps());
    const res = await handler({ draftId: '' });
    expect(res.ok).toBe(false);
    expect((res as ErrorResponse).error.code).toBe('INVALID_REQUEST');
  });

  it('is idempotent for repeated submissions', async () => {
    const handler = createPublishDraftHandler(fixedDeps());
    const first = await handler({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    const second = await handler({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect((first as PublishDraftResponse).data.receiptId).toBe(
      (second as PublishDraftResponse).data.receiptId,
    );
  });

  it('detects idempotency conflict across drafts', async () => {
    const deps = fixedDeps([
      seedDraft({ id: 'draft-1' }),
      seedDraft({ id: 'draft-2', equipmentCode: 'EQ-002' }),
    ]);
    const handler = createPublishDraftHandler(deps);
    await handler({ draftId: 'draft-1', idempotencyKey: 'key-1' });
    const res = await handler({ draftId: 'draft-2', idempotencyKey: 'key-1' });
    expect(res.ok).toBe(false);
    expect((res as ErrorResponse).error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
