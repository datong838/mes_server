import { describe, it, expect, beforeEach } from 'vitest';
import {
  createReviseDraftHandler,
  InMemoryReviseDraftRepo,
  type DraftRecord,
  type ReviseDraftRequest,
  type HandlerResult,
} from './transport.route.reviseDraft.handler.js';

function seedDraft(repo: InMemoryReviseDraftRepo): DraftRecord {
  const draft: DraftRecord = {
    routeId: 'route-1',
    draftId: 'draft-1',
    version: 3,
    name: 'Original',
    stops: [{ stopId: 's1', sequence: 0 }],
    note: 'initial',
  };
  return draft;
}

function makeRequest(overrides?: Partial<ReviseDraftRequest>): ReviseDraftRequest {
  const base: ReviseDraftRequest = {
    routeId: 'route-1',
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedVersion: 3,
    patch: { name: 'Updated', note: 'changed' },
  };
  return { ...base, ...overrides };
}

function expectSuccess(result: HandlerResult) {
  if (!result.ok) {
    throw new Error(`expected success but got error: ${result.code} ${result.message}`);
  }
  return result.data;
}

describe('transport.route.reviseDraft handler', () => {
  let repo: InMemoryReviseDraftRepo;
  let handler: (input: unknown) => Promise<HandlerResult>;
  let idCounter: number;

  beforeEach(async () => {
    repo = new InMemoryReviseDraftRepo();
    await repo.saveDraft(seedDraft(repo));
    idCounter = 0;
    handler = createReviseDraftHandler({
      repo,
      newId: () => {
        idCounter += 1;
        return `receipt-${idCounter}`;
      },
      now: () => new Date('2024-01-01T00:00:00.000Z'),
    });
  });

  it('revises a draft on the happy path', async () => {
    const result = await handler(makeRequest());
    const data = expectSuccess(result);
    expect(data.resultKind).toBe('revised');
    expect(data.routeId).toBe('route-1');
    expect(data.draftId).toBe('draft-1');
    expect(data.version).toBe(4);
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.receiptId).toBe('receipt-1');

    const stored = await repo.findDraft('route-1', 'draft-1');
    expect(stored).toBeDefined();
    expect(stored?.version).toBe(4);
    expect(stored?.name).toBe('Updated');
    expect(stored?.note).toBe('changed');
  });

  it('rejects invalid arguments', async () => {
    const missingKey = await handler({
      routeId: 'route-1',
      draftId: 'draft-1',
      expectedVersion: 3,
      patch: {},
    });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) {
      expect(missingKey.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = await handler(makeRequest({ expectedVersion: -1 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const badStops = await handler(
      makeRequest({
        patch: { stops: [{ stopId: '', sequence: 0 }] },
      }),
    );
    expect(badStops.ok).toBe(false);
    if (!badStops.ok) {
      expect(badStops.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('replays the same idempotent request without double-applying', async () => {
    const first = await handler(makeRequest());
    const firstData = expectSuccess(first);
    expect(firstData.resultKind).toBe('revised');
    expect(firstData.version).toBe(4);

    const second = await handler(makeRequest());
    const secondData = expectSuccess(second);
    expect(secondData.resultKind).toBe('replayed');
    expect(secondData.version).toBe(4);
    expect(secondData.receiptId).toBe(firstData.receiptId);

    const stored = await repo.findDraft('route-1', 'draft-1');
    expect(stored?.version).toBe(4);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const first = await handler(makeRequest());
    expectSuccess(first);

    const conflicting = await handler(makeRequest({ patch: { name: 'Different' } }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('reports version conflict and missing draft', async () => {
    const conflict = await handler(makeRequest({ expectedVersion: 99 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('VERSION_CONFLICT');
    }

    const missing = await handler(makeRequest({ draftId: 'draft-missing' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('NOT_FOUND');
    }
  });
});
