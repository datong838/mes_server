import { describe, expect, it } from 'vitest';
import {
  createInMemoryDraftRepo,
  createInMemoryIdempotencyRepo,
  createReviseDraftHandler,
  type PartitionCapacityDraft,
  type ReviseDraftResponse,
} from './rule.partitionCapacity.reviseDraft.handler.js';

function seedDraft(overrides: Partial<PartitionCapacityDraft> = {}): PartitionCapacityDraft {
  return {
    draftId: 'draft-1',
    partitionName: 'partition-a',
    capacity: 100,
    unit: 'GB',
    remark: 'initial',
    version: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: PartitionCapacityDraft[] = [seedDraft()]) {
  let counter = 0;
  return createReviseDraftHandler({
    draftRepo: createInMemoryDraftRepo(seed),
    idempotencyRepo: createInMemoryIdempotencyRepo(),
    now: () => new Date('2024-02-01T00:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  });
}

describe('rule.partitionCapacity.reviseDraft', () => {
  it('revises an existing draft and bumps version', () => {
    const handler = buildHandler();
    const result = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      expectedVersion: 1,
      patch: { capacity: 200, remark: 'updated' },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const value: ReviseDraftResponse = result.value;
    expect(value.resultKind).toBe('revised');
    expect(value.version).toBe(2);
    expect(value.draft.capacity).toBe(200);
    expect(value.draft.remark).toBe('updated');
    expect(value.draft.partitionName).toBe('partition-a');
    expect(value.receiptId).toBe('receipt-1');
    expect(value.idempotencyKey).toBe('idem-1');
  });

  it('rejects invalid arguments', () => {
    const handler = buildHandler();

    const missingDraftId = handler({
      idempotencyKey: 'idem-1',
      expectedVersion: 1,
      patch: { capacity: 10 },
    });
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) {
      expect(missingDraftId.error.code).toBe('INVALID_ARGUMENT');
    }

    const badCapacity = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-2',
      expectedVersion: 1,
      patch: { capacity: -5 },
    });
    expect(badCapacity.ok).toBe(false);
    if (!badCapacity.ok) {
      expect(badCapacity.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-3',
      expectedVersion: 0,
      patch: { capacity: 10 },
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', () => {
    const handler = buildHandler();
    const request = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-repeat',
      expectedVersion: 1,
      patch: { capacity: 300 },
    };

    const first = handler(request);
    const second = handler(request);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value).toEqual(first.value);
    expect(second.value.version).toBe(2);
    expect(second.value.receiptId).toBe(first.value.receiptId);
  });

  it('reports version conflict when expectedVersion is stale', () => {
    const handler = buildHandler();
    const result = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-stale',
      expectedVersion: 9,
      patch: { capacity: 50 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('VERSION_CONFLICT');
    }
  });

  it('returns unchanged when patch matches current draft', () => {
    const handler = buildHandler();
    const result = handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-noop',
      expectedVersion: 1,
      patch: { capacity: 100 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('unchanged');
    expect(result.value.version).toBe(1);
  });
});
