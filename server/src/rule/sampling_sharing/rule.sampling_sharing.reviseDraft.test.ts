import { describe, expect, it } from 'vitest';

import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type Clock,
  type DraftRecord,
  type HandlerDeps,
  type ReviseDraftRequest,
} from './rule.sampling_sharing.reviseDraft.handler.js';

function fixedClock(iso: string): Clock {
  return {
    now(): Date {
      return new Date(iso);
    },
  };
}

function makeDeps(seed: DraftRecord[] = []): HandlerDeps {
  const base = createInMemoryDeps();
  let counter = 0;
  const deps: HandlerDeps = {
    draftRepo: base.draftRepo,
    idempotencyRepo: base.idempotencyRepo,
    clock: fixedClock('2024-05-01T10:00:00.000Z'),
    idGenerator: () => {
      counter += 1;
      return `receipt-${counter}`;
    },
  };
  for (const record of seed) {
    void deps.draftRepo.save(record);
  }
  return deps;
}

function seedDraft(): DraftRecord {
  return {
    draftId: 'draft-1',
    version: 3,
    samplingPlanId: 'plan-a',
    sharingScope: 'internal',
    sampleSize: 10,
    remark: 'initial',
    updatedAt: '2024-04-01T00:00:00.000Z',
  };
}

function baseRequest(): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 3,
    patch: {
      sharingScope: 'partner',
      sampleSize: 25,
      remark: 'revised',
    },
    operatorId: 'user-1',
  };
}

describe('rule.sampling_sharing.reviseDraft', () => {
  it('revises a draft on the happy path', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler(baseRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.draftId).toBe('draft-1');
    expect(result.data.version).toBe(4);
    expect(result.data.idempotencyKey).toBe('idem-1');
    expect(result.data.revisedAt).toBe('2024-05-01T10:00:00.000Z');

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.version).toBe(4);
    expect(stored?.sharingScope).toBe('partner');
    expect(stored?.sampleSize).toBe(25);
    expect(stored?.remark).toBe('revised');
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const missingDraftId = await handler({
      ...baseRequest(),
      draftId: '',
    });
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) {
      expect(missingDraftId.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler({
      ...baseRequest(),
      expectedVersion: -1,
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const badScope = await handler({
      ...baseRequest(),
      patch: { sharingScope: 'galaxy' },
    });
    expect(badScope.ok).toBe(false);
    if (!badScope.ok) {
      expect(badScope.code).toBe('INVALID_ARGUMENT');
    }

    const badSampleSize = await handler({
      ...baseRequest(),
      patch: { sampleSize: 0 },
    });
    expect(badSampleSize.ok).toBe(false);
    if (!badSampleSize.ok) {
      expect(badSampleSize.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const first = await handler(baseRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    const second = await handler(baseRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }

    expect(second.data).toEqual(first.data);

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(4);

    const conflicting = await handler({
      ...baseRequest(),
      patch: { sampleSize: 99 },
    });
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('reports version conflict and missing draft', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const stale = await handler({
      ...baseRequest(),
      expectedVersion: 2,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.code).toBe('VERSION_CONFLICT');
    }

    const missing = await handler({
      ...baseRequest(),
      draftId: 'draft-missing',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('DRAFT_NOT_FOUND');
    }
  });

  it('returns unchanged when patch matches current content', async () => {
    const deps = makeDeps([seedDraft()]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      ...baseRequest(),
      patch: { sampleSize: 10, remark: 'initial' },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.resultKind).toBe('unchanged');
    expect(result.data.version).toBe(3);

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(3);
  });
});
