import { describe, expect, it } from 'vitest';
import {
  createApplyDraftHandler,
  createInMemoryApplyDraftRepo,
  type ApplyDraftRepo,
  type DraftRecord,
} from './quality.samplingMethodAvailability.applyDraft.handler.js';

function buildDraft(overrides?: Partial<DraftRecord>): DraftRecord {
  return {
    draftId: 'draft-001',
    status: 'draft',
    samplingMethodCode: 'SM-AQL-1.5',
    availability: true,
    ...overrides,
  };
}

function buildHandler(repo?: ApplyDraftRepo) {
  let counter = 0;
  const fixedNow = new Date('2024-05-01T00:00:00.000Z');
  return createApplyDraftHandler({
    repo: repo ?? createInMemoryApplyDraftRepo({ drafts: [buildDraft()] }),
    now: () => fixedNow,
    newId: () => `receipt-${++counter}`,
  });
}

describe('quality.samplingMethodAvailability.applyDraft', () => {
  it('applies a draft and returns an applied receipt', async () => {
    const handler = buildHandler();
    const resp = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0001' });
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data.resultKind).toBe('applied');
      expect(resp.data.draftId).toBe('draft-001');
      expect(resp.data.idempotencyKey).toBe('idem-key-0001');
      expect(resp.data.receiptId).toBe('receipt-1');
      expect(resp.data.appliedAt).toBe('2024-05-01T00:00:00.000Z');
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = buildHandler();
    const missingDraft = await handler({ idempotencyKey: 'idem-key-0002' });
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) {
      expect(missingDraft.code).toBe('INVALID_ARGUMENT');
    }

    const shortKey = await handler({ draftId: 'draft-001', idempotencyKey: 'short' });
    expect(shortKey.ok).toBe(false);
    if (!shortKey.ok) {
      expect(shortKey.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays the same receipt for a repeated idempotencyKey', async () => {
    const handler = buildHandler();
    const first = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0003' });
    const second = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0003' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.resultKind).toBe('replayed');
      expect(second.data.receiptId).toBe(first.data.receiptId);
      expect(second.data.appliedAt).toBe(first.data.appliedAt);
    }
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const handler = buildHandler();
    const resp = await handler({ draftId: 'draft-missing', idempotencyKey: 'idem-key-0004' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.code).toBe('DRAFT_NOT_FOUND');
    }
  });

  it('returns DRAFT_NOT_APPLICABLE for already applied draft', async () => {
    const repo = createInMemoryApplyDraftRepo({ drafts: [buildDraft({ status: 'applied' })] });
    const handler = buildHandler(repo);
    const resp = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0005' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.code).toBe('DRAFT_NOT_APPLICABLE');
    }
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused for another draft', async () => {
    const repo = createInMemoryApplyDraftRepo({
      drafts: [buildDraft(), buildDraft({ draftId: 'draft-002' })],
    });
    const handler = buildHandler(repo);
    const first = await handler({ draftId: 'draft-001', idempotencyKey: 'idem-key-0006' });
    expect(first.ok).toBe(true);
    const conflict = await handler({ draftId: 'draft-002', idempotencyKey: 'idem-key-0006' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
