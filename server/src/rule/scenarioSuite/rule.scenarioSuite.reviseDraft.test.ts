import { describe, expect, it } from 'vitest';
import {
  InMemoryScenarioSuiteRepo,
  createReviseDraftHandler,
  type DraftRecord,
  type ReviseDraftDeps,
} from './rule.scenarioSuite.reviseDraft.handler.js';

function makeDeps(seed?: DraftRecord[]): ReviseDraftDeps {
  const repo = new InMemoryScenarioSuiteRepo();
  for (const draft of seed ?? []) {
    void repo.saveDraft(draft);
  }
  let counter = 0;
  return {
    repo,
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `receipt-${(counter += 1)}`,
  };
}

const baseDraft: DraftRecord = {
  scenarioSuiteId: 'suite-1',
  draftId: 'draft-1',
  revision: 3,
  payload: { name: 'suite', steps: ['a'] },
  updatedAt: '2023-12-31T00:00:00.000Z',
};

describe('rule.scenarioSuite.reviseDraft handler', () => {
  it('revises a draft on the happy path', async () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      scenarioSuiteId: 'suite-1',
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { name: 'suite-v2', steps: ['a', 'b'] },
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.revision).toBe(4);
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.receiptId).toBe('receipt-1');

    const stored = await deps.repo.getDraft('suite-1', 'draft-1');
    expect(stored?.revision).toBe(4);
    expect(stored?.payload).toEqual({ name: 'suite-v2', steps: ['a', 'b'] });
  });

  it('rejects invalid arguments', async () => {
    const handler = createReviseDraftHandler(makeDeps([baseDraft]));

    const missing = await handler({ scenarioSuiteId: 'suite-1', draftId: 'draft-1' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler({
      scenarioSuiteId: 'suite-1',
      draftId: 'draft-1',
      baseRevision: 0,
      patch: { name: 'x' },
    });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler({
      scenarioSuiteId: 'suite-1',
      draftId: 'draft-1',
      baseRevision: 3,
      patch: {},
    });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps([baseDraft]);
    const handler = createReviseDraftHandler(deps);
    const req = {
      scenarioSuiteId: 'suite-1',
      draftId: 'draft-1',
      baseRevision: 3,
      patch: { name: 'suite-v2' },
      idempotencyKey: 'idem-dup',
    };

    const first = await handler(req);
    const second = await handler(req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.revision).toBe(first.value.revision);
    expect(second.value.resultKind).toBe(first.value.resultKind);

    const stored = await deps.repo.getDraft('suite-1', 'draft-1');
    expect(stored?.revision).toBe(4);
  });

  it('reports revision conflict and missing draft', async () => {
    const handler = createReviseDraftHandler(makeDeps([baseDraft]));

    const conflict = await handler({
      scenarioSuiteId: 'suite-1',
      draftId: 'draft-1',
      baseRevision: 2,
      patch: { name: 'x' },
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('REVISION_CONFLICT');

    const notFound = await handler({
      scenarioSuiteId: 'suite-1',
      draftId: 'missing',
      baseRevision: 1,
      patch: { name: 'x' },
    });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe('NOT_FOUND');
  });
});
