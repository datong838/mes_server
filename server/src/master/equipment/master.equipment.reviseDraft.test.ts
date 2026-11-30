import { describe, expect, it } from 'vitest';
import {
  InMemoryEquipmentDraftRepo,
  ReviseDraftService,
  createReviseDraftHandler,
  type EquipmentDraftRecord,
  type HandlerResult,
  type ReviseDraftRequest,
  type ReviseDraftResponse,
} from './master.equipment.reviseDraft.handler.js';

function seedDraft(repo: InMemoryEquipmentDraftRepo, overrides: Partial<EquipmentDraftRecord> = {}): EquipmentDraftRecord {
  const record: EquipmentDraftRecord = {
    draftId: 'draft-1',
    version: 1,
    name: 'Pump A',
    code: 'EQ-001',
    category: 'pump',
    location: 'line-1',
    attributes: { power: 10 },
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
  repo.saveDraft(record);
  return record;
}

function makeHandler() {
  const repo = new InMemoryEquipmentDraftRepo();
  let counter = 0;
  const handler = createReviseDraftHandler({
    repo,
    now: () => new Date('2024-02-02T00:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  });
  return { repo, handler };
}

function expectSuccess(result: HandlerResult): ReviseDraftResponse {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected success but got ${result.code}`);
  }
  return result.data;
}

describe('master.equipment.reviseDraft handler', () => {
  it('revises a draft on the happy path', () => {
    const { repo, handler } = makeHandler();
    seedDraft(repo);

    const req: ReviseDraftRequest = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      expectedVersion: 1,
      patch: { name: 'Pump B', attributes: { power: 20, voltage: 380 } },
    };

    const data = expectSuccess(handler(req));
    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.version).toBe(2);
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.receiptId).toBe('receipt-1');
    expect(data.revisedAt).toBe('2024-02-02T00:00:00.000Z');

    const stored = repo.findDraft('draft-1');
    expect(stored).toBeDefined();
    expect(stored?.version).toBe(2);
    expect(stored?.name).toBe('Pump B');
    expect(stored?.code).toBe('EQ-001');
    expect(stored?.attributes).toEqual({ power: 20, voltage: 380 });
  });

  it('returns noop when patch carries no content', () => {
    const { repo, handler } = makeHandler();
    seedDraft(repo);

    const data = expectSuccess(
      handler({ draftId: 'draft-1', idempotencyKey: 'idem-noop', expectedVersion: 1, patch: {} }),
    );
    expect(data.resultKind).toBe('noop');
    expect(data.version).toBe(1);
    expect(repo.findDraft('draft-1')?.version).toBe(1);
  });

  it('rejects invalid arguments', () => {
    const { repo, handler } = makeHandler();
    seedDraft(repo);

    const missingDraftId = handler({ idempotencyKey: 'k', expectedVersion: 1, patch: { name: 'x' } });
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) {
      expect(missingDraftId.code).toBe('INVALID_ARGUMENT');
    }

    const badVersion = handler({ draftId: 'draft-1', idempotencyKey: 'k', expectedVersion: -1, patch: {} });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      expect(badVersion.code).toBe('INVALID_ARGUMENT');
    }

    const badPatch = handler({
      draftId: 'draft-1',
      idempotencyKey: 'k',
      expectedVersion: 1,
      patch: { attributes: { power: { nested: true } } },
    });
    expect(badPatch.ok).toBe(false);
    if (!badPatch.ok) {
      expect(badPatch.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions', () => {
    const { repo, handler } = makeHandler();
    seedDraft(repo);

    const req: ReviseDraftRequest = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-repeat',
      expectedVersion: 1,
      patch: { location: 'line-2' },
    };

    const first = expectSuccess(handler(req));
    const second = expectSuccess(handler(req));

    expect(second).toEqual(first);
    expect(repo.findDraft('draft-1')?.version).toBe(2);

    const conflicting = handler({ ...req, patch: { location: 'line-3' } });
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('reports missing draft and version conflict', () => {
    const { repo, handler } = makeHandler();
    seedDraft(repo);

    const missing = handler({ draftId: 'draft-x', idempotencyKey: 'k1', expectedVersion: 1, patch: { name: 'x' } });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('DRAFT_NOT_FOUND');
    }

    const conflict = handler({ draftId: 'draft-1', idempotencyKey: 'k2', expectedVersion: 99, patch: { name: 'x' } });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('VERSION_CONFLICT');
    }
  });

  it('service can be constructed directly', () => {
    const repo = new InMemoryEquipmentDraftRepo();
    seedDraft(repo);
    const service = new ReviseDraftService(repo, () => new Date('2024-03-03T00:00:00.000Z'), () => 'r-1');
    const result = service.revise({
      draftId: 'draft-1',
      idempotencyKey: 'svc-1',
      expectedVersion: 1,
      patch: { category: 'valve' },
    });
    const data = expectSuccess(result);
    expect(data.resultKind).toBe('revised');
    expect(data.receiptId).toBe('r-1');
    expect(repo.findDraft('draft-1')?.category).toBe('valve');
  });
});
