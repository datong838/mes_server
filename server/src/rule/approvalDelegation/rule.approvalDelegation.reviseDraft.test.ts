import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type DraftRecord,
  type HandlerDeps,
  type ReviseDraftResult,
} from './rule.approvalDelegation.reviseDraft.handler.js';

function seedDraft(deps: HandlerDeps): DraftRecord {
  const draft: DraftRecord = {
    draftId: 'draft-1',
    version: 1,
    name: 'Initial delegation',
    description: 'base',
    approverIds: ['u-1'],
    active: true,
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
  void deps.draftRepo.save(draft);
  return draft;
}

function makeDeps(): HandlerDeps {
  let seq = 0;
  const deps = createInMemoryDeps();
  deps.newId = () => `receipt-${++seq}`;
  deps.now = () => new Date('2024-02-02T03:04:05.000Z');
  return deps;
}

describe('rule.approvalDelegation.reviseDraft', () => {
  it('revises an existing draft and returns a receipt', async () => {
    const deps = makeDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const resp = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-1',
      expectedVersion: 1,
      operatorId: 'u-9',
      patch: { name: 'Updated delegation', approverIds: ['u-2', 'u-3'] },
    });

    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    const data: ReviseDraftResult = resp.data;
    expect(data.resultKind).toBe('revised');
    expect(data.draftId).toBe('draft-1');
    expect(data.version).toBe(2);
    expect(data.receiptId).toBe('receipt-1');
    expect(data.idempotencyKey).toBe('idem-1');

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.name).toBe('Updated delegation');
    expect(stored?.approverIds).toEqual(['u-2', 'u-3']);
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const deps = makeDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const missingKey = await handler({
      draftId: 'draft-1',
      expectedVersion: 1,
      operatorId: 'u-9',
      patch: { name: 'x' },
    });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-2',
      expectedVersion: 0,
      operatorId: 'u-9',
      patch: { name: 'x' },
    });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-3',
      expectedVersion: 1,
      operatorId: 'u-9',
      patch: {},
    });
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const payload = {
      draftId: 'draft-1',
      idempotencyKey: 'idem-dup',
      expectedVersion: 1,
      operatorId: 'u-9',
      patch: { description: 'first revision' },
    };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.version).toBe(2);
  });

  it('reports version conflict and missing draft', async () => {
    const deps = makeDeps();
    seedDraft(deps);
    const handler = createReviseDraftHandler(deps);

    const conflict = await handler({
      draftId: 'draft-1',
      idempotencyKey: 'idem-c',
      expectedVersion: 5,
      operatorId: 'u-9',
      patch: { active: false },
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('VERSION_CONFLICT');

    const missing = await handler({
      draftId: 'draft-x',
      idempotencyKey: 'idem-m',
      expectedVersion: 1,
      operatorId: 'u-9',
      patch: { active: false },
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');
  });
});
