import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  isHandlerError,
  type CostAllocationDraft,
  type ReviseDraftRequest,
} from './rule.costAllocation.reviseDraft.handler.js';

function seedDraft(): CostAllocationDraft {
  return {
    draftId: 'draft-1',
    version: 1,
    lines: [{ accountCode: 'A', ratio: 1 }],
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeHandler() {
  let seq = 0;
  const deps = createInMemoryDeps([seedDraft()]);
  deps.newId = () => `id-${(seq += 1)}`;
  deps.now = () => '2024-02-01T00:00:00.000Z';
  return createReviseDraftHandler(deps);
}

function validRequest(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    expectedVersion: 1,
    lines: [
      { accountCode: 'A', ratio: 0.6 },
      { accountCode: 'B', ratio: 0.4 },
    ],
    idempotencyKey: 'key-1',
    ...overrides,
  };
}

describe('rule.costAllocation.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const handler = makeHandler();
    const result = await handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.idempotencyKey).toBe('key-1');
    expect(result.value.draft.version).toBe(2);
    expect(result.value.draft.lines).toHaveLength(2);
    expect(result.value.receiptId).toBeTruthy();
  });

  it('rejects invalid arguments', async () => {
    const handler = makeHandler();
    const badLines = await handler(validRequest({ lines: [{ accountCode: 'A', ratio: 0.5 }] }));
    expect(badLines.ok).toBe(false);
    if (!badLines.ok) {
      expect(badLines.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler(validRequest({ expectedVersion: 0 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingDraft = await handler(validRequest({ draftId: 'nope' }));
    expect(missingDraft.ok).toBe(false);
    if (!missingDraft.ok) {
      expect(missingDraft.error.code).toBe('DRAFT_NOT_FOUND');
    }
  });

  it('is idempotent for repeated submissions', async () => {
    const handler = makeHandler();
    const first = await handler(validRequest());
    const second = await handler(validRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.draft.version).toBe(first.value.draft.version);
  });

  it('detects version conflicts', async () => {
    const handler = makeHandler();
    const result = await handler(validRequest({ expectedVersion: 5, idempotencyKey: 'key-conflict' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('VERSION_CONFLICT');
    }
  });

  it('narrows handler errors with the generic guard', () => {
    const err = { code: 'INVALID_ARGUMENT' as const, message: 'x' };
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError({ draftId: 'draft-1' })).toBe(false);
  });
});
