import { describe, expect, it } from 'vitest';

import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type HandlerDeps,
  type InMemoryStore,
  type QualityCharacteristicDraft,
  type ReviseDraftRequest,
  type ReviseDraftResponse,
} from './dictionary.qualityCharacteristic.reviseDraft.handler.js';

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function seedDraft(overrides?: Partial<QualityCharacteristicDraft>): QualityCharacteristicDraft {
  return {
    draftId: 'draft-1',
    version: 3,
    code: 'QC-001',
    name: '外观检查',
    description: '初始描述',
    category: 'visual',
    enabled: true,
    updatedAt: '2024-04-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildDeps(store?: Partial<InMemoryStore>): HandlerDeps {
  const base = createInMemoryDeps(store);
  let counter = 0;
  return {
    ...base,
    clock: { now: () => FIXED_NOW },
    idGenerator: () => {
      counter += 1;
      return `receipt-${counter}`;
    },
  };
}

function buildRequest(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 3,
    patch: { name: '外观检查（修订）' },
    operatorId: 'user-1',
    ...overrides,
  };
}

function expectOk(
  result: Awaited<ReturnType<ReturnType<typeof createReviseDraftHandler>>>,
): ReviseDraftResponse {
  if (!result.ok) {
    throw new Error(`expected ok result, got error: ${result.error.code}`);
  }
  return result.data;
}

describe('dictionary.qualityCharacteristic.reviseDraft', () => {
  it('revises a draft and bumps version (normal path)', async () => {
    const drafts = new Map<string, QualityCharacteristicDraft>();
    drafts.set('draft-1', seedDraft());
    const deps = buildDeps({ drafts });
    const handler = createReviseDraftHandler(deps);

    const result = await handler(buildRequest());
    const data = expectOk(result);

    expect(data.resultKind).toBe('revised');
    expect(data.version).toBe(4);
    expect(data.draftId).toBe('draft-1');
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.revisedAt).toBe(FIXED_NOW.toISOString());
    expect(data.receiptId).toBe('receipt-1');

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.name).toBe('外观检查（修订）');
    expect(stored?.version).toBe(4);
    expect(stored?.updatedAt).toBe(FIXED_NOW.toISOString());
  });

  it('returns unchanged when patch equals current values', async () => {
    const drafts = new Map<string, QualityCharacteristicDraft>();
    drafts.set('draft-1', seedDraft());
    const deps = buildDeps({ drafts });
    const handler = createReviseDraftHandler(deps);

    const result = await handler(buildRequest({ patch: { name: '外观检查' } }));
    const data = expectOk(result);

    expect(data.resultKind).toBe('unchanged');
    expect(data.version).toBe(3);

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(3);
  });

  it('rejects invalid arguments', async () => {
    const drafts = new Map<string, QualityCharacteristicDraft>();
    drafts.set('draft-1', seedDraft());
    const deps = buildDeps({ drafts });
    const handler = createReviseDraftHandler(deps);

    const missingDraftId = await handler({ ...buildRequest(), draftId: '' });
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) {
      expect(missingDraftId.error.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({ ...buildRequest(), expectedVersion: -1 });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
    }

    const emptyPatch = await handler({ ...buildRequest(), patch: {} });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) {
      expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');
    }

    const badEnabled = await handler({
      ...buildRequest(),
      patch: { enabled: 'yes' },
    });
    expect(badEnabled.ok).toBe(false);
    if (!badEnabled.ok) {
      expect(badEnabled.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('returns the same receipt on duplicate submission (idempotency)', async () => {
    const drafts = new Map<string, QualityCharacteristicDraft>();
    drafts.set('draft-1', seedDraft());
    const deps = buildDeps({ drafts });
    const handler = createReviseDraftHandler(deps);

    const first = expectOk(await handler(buildRequest()));
    const second = expectOk(await handler(buildRequest()));

    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(4);

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(4);
  });

  it('reports version conflict and missing draft', async () => {
    const drafts = new Map<string, QualityCharacteristicDraft>();
    drafts.set('draft-1', seedDraft());
    const deps = buildDeps({ drafts });
    const handler = createReviseDraftHandler(deps);

    const conflict = await handler(buildRequest({ expectedVersion: 2 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONFLICT');
    }

    const notFound = await handler(buildRequest({ draftId: 'missing', idempotencyKey: 'idem-2' }));
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.error.code).toBe('DRAFT_NOT_FOUND');
    }
  });
});
