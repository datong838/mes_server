import { describe, expect, it } from 'vitest';
import {
  createMaterializeNativeDraftHandler,
  type DraftRecord,
  type HandlerDeps,
  type MaterializeNativeDraftResponse,
} from './rule.qualityObligation.materializeNativeDraft.handler.js';

interface Harness {
  deps: HandlerDeps;
  drafts: Map<string, DraftRecord>;
  receipts: Map<string, MaterializeNativeDraftResponse>;
  savedArtifacts: Array<{ draftId: string; checksum: string }>;
}

function createHarness(seedDrafts: DraftRecord[] = []): Harness {
  const drafts = new Map<string, DraftRecord>();
  for (const d of seedDrafts) {
    drafts.set(d.draftId, d);
  }
  const receipts = new Map<string, MaterializeNativeDraftResponse>();
  const savedArtifacts: Array<{ draftId: string; checksum: string }> = [];
  let seq = 0;
  const deps: HandlerDeps = {
    draftRepo: {
      async findById(draftId: string): Promise<DraftRecord | null> {
        return drafts.get(draftId) ?? null;
      },
      async saveMaterialized(draftId, artifact): Promise<void> {
        const current = drafts.get(draftId);
        if (current) {
          drafts.set(draftId, { ...current, status: 'materialized' });
        }
        savedArtifacts.push({ draftId, checksum: artifact.checksum });
      },
    },
    receiptRepo: {
      async findByIdempotencyKey(
        key: string,
      ): Promise<MaterializeNativeDraftResponse | null> {
        return receipts.get(key) ?? null;
      },
      async save(key, response): Promise<void> {
        receipts.set(key, response);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: {
      next(prefix: string): string {
        seq += 1;
        return `${prefix}-${seq}`;
      },
    },
  };
  return { deps, drafts, receipts, savedArtifacts };
}

const validDraft: DraftRecord = {
  draftId: 'draft-001',
  status: 'draft',
  content: { obligation: 'quality', level: 'high' },
};

const validRequest = {
  draftId: 'draft-001',
  idempotencyKey: 'idem-key-0001',
  targetFormat: 'native' as const,
};

describe('rule.qualityObligation.materializeNativeDraft', () => {
  it('materializes a draft on the happy path', async () => {
    const h = createHarness([validDraft]);
    const handler = createMaterializeNativeDraftHandler(h.deps);

    const result = await handler(validRequest);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('created');
    expect(result.data.draftId).toBe('draft-001');
    expect(result.data.idempotencyKey).toBe('idem-key-0001');
    expect(result.data.artifact.format).toBe('native');
    expect(result.data.artifact.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(result.data.artifact.size).toBeGreaterThan(0);
    expect(result.data.materializedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(h.savedArtifacts).toHaveLength(1);
    expect(h.drafts.get('draft-001')?.status).toBe('materialized');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const h = createHarness([validDraft]);
    const handler = createMaterializeNativeDraftHandler(h.deps);

    const badFormat = await handler({ ...validRequest, targetFormat: 'xml' });
    expect(badFormat.ok).toBe(false);
    if (badFormat.ok) return;
    expect(badFormat.code).toBe('INVALID_ARGUMENT');

    const badKey = await handler({ ...validRequest, idempotencyKey: 'short' });
    expect(badKey.ok).toBe(false);
    if (badKey.ok) return;
    expect(badKey.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.code).toBe('INVALID_ARGUMENT');

    expect(h.savedArtifacts).toHaveLength(0);
  });

  it('returns DRAFT_NOT_FOUND for unknown draft', async () => {
    const h = createHarness([]);
    const handler = createMaterializeNativeDraftHandler(h.deps);

    const result = await handler(validRequest);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('DRAFT_NOT_FOUND');
  });

  it('is idempotent on duplicate submission', async () => {
    const h = createHarness([validDraft]);
    const handler = createMaterializeNativeDraftHandler(h.deps);

    const first = await handler(validRequest);
    const second = await handler(validRequest);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.data.resultKind).toBe('created');
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.artifact.checksum).toBe(first.data.artifact.checksum);
    expect(h.savedArtifacts).toHaveLength(1);
  });

  it('rejects idempotency key reuse across different drafts', async () => {
    const otherDraft: DraftRecord = {
      draftId: 'draft-002',
      status: 'draft',
      content: { obligation: 'quality' },
    };
    const h = createHarness([validDraft, otherDraft]);
    const handler = createMaterializeNativeDraftHandler(h.deps);

    const first = await handler(validRequest);
    expect(first.ok).toBe(true);

    const conflict = await handler({ ...validRequest, draftId: 'draft-002' });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
