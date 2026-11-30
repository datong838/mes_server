import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftRequest,
  type ReviseDraftResponse,
} from './rule.productionTolerance.reviseDraft.handler.js';

export type { ReviseDraftResponse };

function seedDraft(overrides?: Partial<DraftRecord>): DraftRecord {
  return {
    id: 'draft-1',
    toleranceCode: 'TOL-001',
    version: 1,
    status: 'draft',
    lowerLimit: -0.5,
    upperLimit: 0.5,
    unit: 'mm',
    remark: 'initial',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function fixedDeps(seed?: DraftRecord[]) {
  let counter = 0;
  const deps = createInMemoryDeps(seed);
  deps.newId = () => `receipt-${String(++counter)}`;
  deps.clock = () => new Date('2024-02-02T00:00:00.000Z');
  return deps;
}

describe('rule.productionTolerance.reviseDraft', () => {
  it('revises an existing draft successfully', async () => {
    const deps = fixedDeps([seedDraft()]);
    const handle = createReviseDraftHandler(deps);

    const req: ReviseDraftRequest = {
      draftId: 'draft-1',
      expectedVersion: 1,
      lowerLimit: -0.25,
      upperLimit: 0.75,
      remark: 'tightened',
      idempotencyKey: 'idem-ok',
    };

    const res = await handle(req);
    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    const data = res.data as ReviseDraftResponse;
    expect(data.resultKind).toBe('revised');
    expect(data.idempotencyKey).toBe('idem-ok');
    expect(data.receiptId).toBe('receipt-1');
    expect(data.draft.version).toBe(2);
    expect(data.draft.status).toBe('revised');
    expect(data.draft.lowerLimit).toBe(-0.25);
    expect(data.draft.upperLimit).toBe(0.75);
    expect(data.draft.remark).toBe('tightened');
    expect(data.draft.updatedAt).toBe('2024-02-02T00:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const deps = fixedDeps([seedDraft()]);
    const handle = createReviseDraftHandler(deps);

    const missingId = await handle({ draftId: '', expectedVersion: 1 } as ReviseDraftRequest);
    expect(missingId.ok).toBe(false);
    expect(missingId.error?.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handle({
      draftId: 'draft-1',
      expectedVersion: 0,
    } as ReviseDraftRequest);
    expect(badVersion.ok).toBe(false);
    expect(badVersion.error?.code).toBe('INVALID_ARGUMENT');

    const badRange = await handle({
      draftId: 'draft-1',
      expectedVersion: 1,
      lowerLimit: 2,
      upperLimit: 1,
    });
    expect(badRange.ok).toBe(false);
    expect(badRange.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = fixedDeps([seedDraft()]);
    const handle = createReviseDraftHandler(deps);

    const req: ReviseDraftRequest = {
      draftId: 'draft-1',
      expectedVersion: 1,
      lowerLimit: -0.1,
      idempotencyKey: 'idem-dup',
    };

    const first = await handle(req);
    expect(first.ok).toBe(true);
    const firstData = first.data as ReviseDraftResponse;

    const second = await handle(req);
    expect(second.ok).toBe(true);
    const secondData = second.data as ReviseDraftResponse;

    expect(secondData.receiptId).toBe(firstData.receiptId);
    expect(secondData.idempotencyKey).toBe('idem-dup');
    expect(secondData.draft.version).toBe(firstData.draft.version);
  });

  it('reports NOT_FOUND and VERSION_CONFLICT appropriately', async () => {
    const deps = fixedDeps([seedDraft()]);
    const handle = createReviseDraftHandler(deps);

    const notFound = await handle({ draftId: 'missing', expectedVersion: 1 });
    expect(notFound.ok).toBe(false);
    expect(notFound.error?.code).toBe('NOT_FOUND');

    const conflict = await handle({ draftId: 'draft-1', expectedVersion: 5 });
    expect(conflict.ok).toBe(false);
    expect(conflict.error?.code).toBe('VERSION_CONFLICT');
  });
});
