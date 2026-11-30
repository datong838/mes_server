import { describe, expect, it } from 'vitest';
import {
  createInMemoryOperationTypeRepo,
  createReviseDraftHandler,
  type OperationTypeDraftRecord,
} from './dictionary.operationType.reviseDraft.handler.js';

function seedRecord(overrides: Partial<OperationTypeDraftRecord> = {}): OperationTypeDraftRecord {
  return {
    id: 'ot-1',
    code: 'OP_TYPE_1',
    name: 'Original Name',
    description: 'Original description',
    status: 'draft',
    revision: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: OperationTypeDraftRecord[] = [seedRecord()]) {
  const repo = createInMemoryOperationTypeRepo(seed);
  let counter = 0;
  const handler = createReviseDraftHandler({
    repo,
    now: () => new Date('2024-02-02T00:00:00.000Z'),
    newId: () => `id-${++counter}`,
  });
  return { repo, handler };
}

describe('dictionary.operationType.reviseDraft', () => {
  it('revises a draft and bumps revision', () => {
    const { repo, handler } = buildHandler();
    const result = handler({
      id: 'ot-1',
      expectedRevision: 1,
      patch: { name: '  New Name  ', description: 'New description' },
      idempotencyKey: 'key-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.idempotencyKey).toBe('key-1');
    expect(result.data.record.name).toBe('New Name');
    expect(result.data.record.description).toBe('New description');
    expect(result.data.record.revision).toBe(2);
    expect(result.data.record.updatedAt).toBe('2024-02-02T00:00:00.000Z');
    const stored = repo.findById('ot-1');
    expect(stored?.revision).toBe(2);
    expect(stored?.name).toBe('New Name');
  });

  it('rejects invalid arguments', () => {
    const { handler } = buildHandler();
    expect(handler(null)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(handler({ id: '', expectedRevision: 1, patch: { name: 'x' } })).toMatchObject({
      ok: false,
      code: 'INVALID_ARGUMENT',
    });
    expect(handler({ id: 'ot-1', expectedRevision: -1, patch: { name: 'x' } })).toMatchObject({
      ok: false,
      code: 'INVALID_ARGUMENT',
    });
    expect(handler({ id: 'ot-1', expectedRevision: 1, patch: {} })).toMatchObject({
      ok: false,
      code: 'INVALID_ARGUMENT',
    });
    expect(
      handler({ id: 'ot-1', expectedRevision: 1, patch: { unknown: 'x' } }),
    ).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(
      handler({ id: 'ot-1', expectedRevision: 1, patch: { name: '   ' } }),
    ).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
  });

  it('replays the same idempotency key without double revision', () => {
    const { repo, handler } = buildHandler();
    const request = {
      id: 'ot-1',
      expectedRevision: 1,
      patch: { name: 'Idempotent Name' },
      idempotencyKey: 'key-dup',
    };
    const first = handler(request);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = handler(request);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.record.revision).toBe(2);
    expect(repo.findById('ot-1')?.revision).toBe(2);
  });

  it('reports revision conflict and non-editable status', () => {
    const { handler } = buildHandler();
    expect(
      handler({ id: 'ot-1', expectedRevision: 99, patch: { name: 'x' } }),
    ).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(
      handler({ id: 'missing', expectedRevision: 1, patch: { name: 'x' } }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const published = buildHandler([seedRecord({ status: 'published' })]);
    expect(
      published.handler({ id: 'ot-1', expectedRevision: 1, patch: { name: 'x' } }),
    ).toMatchObject({ ok: false, code: 'NOT_EDITABLE' });
  });
});
