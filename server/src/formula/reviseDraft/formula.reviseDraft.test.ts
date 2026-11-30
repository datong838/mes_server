import { describe, expect, it } from 'vitest';
import {
  InMemoryDraftRepo,
  InMemoryIdempotencyStore,
  createReviseDraftHandler,
  type FormulaDraft,
} from './formula.reviseDraft.handler.js';

function seedDraft(overrides: Partial<FormulaDraft> = {}): FormulaDraft {
  return {
    id: 'draft-1',
    formulaId: 'formula-1',
    revision: 3,
    expression: 'a + b',
    status: 'draft',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildHandler(seed: FormulaDraft[] = [seedDraft()]) {
  const repo = new InMemoryDraftRepo(seed);
  const idempotency = new InMemoryIdempotencyStore();
  const handler = createReviseDraftHandler({
    repo,
    idempotency,
    newId: () => 'generated-id',
    now: () => '2024-02-02T00:00:00.000Z',
  });
  return { handler, repo, idempotency };
}

describe('formula.reviseDraft handler', () => {
  it('revises an existing draft on the happy path', async () => {
    const { handler, repo } = buildHandler();
    const res = await handler({
      formulaId: 'formula-1',
      expression: 'a + b + c',
      expectedRevision: 3,
      requestId: 'req-1',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.idempotent).toBe(false);
    expect(res.data.draft.revision).toBe(4);
    expect(res.data.draft.expression).toBe('a + b + c');
    expect(res.data.draft.status).toBe('revised');
    expect(res.data.draft.updatedAt).toBe('2024-02-02T00:00:00.000Z');
    const persisted = await repo.findByFormulaId('formula-1');
    expect(persisted?.revision).toBe(4);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = buildHandler();
    const missing = await handler({ formulaId: 'formula-1', expectedRevision: 3, requestId: 'req-1' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler({
      formulaId: 'formula-1',
      expression: 'x',
      expectedRevision: -1,
      requestId: 'req-2',
    });
    expect(badRevision.ok).toBe(false);
    if (badRevision.ok) return;
    expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated requestId', async () => {
    const { handler, repo } = buildHandler();
    const payload = {
      formulaId: 'formula-1',
      expression: 'a + b + c',
      expectedRevision: 3,
      requestId: 'req-dup',
    };
    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotent).toBe(false);

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotent).toBe(true);
    expect(second.data.draft.revision).toBe(first.data.draft.revision);

    const persisted = await repo.findByFormulaId('formula-1');
    expect(persisted?.revision).toBe(4);
  });

  it('returns NOT_FOUND and REVISION_CONFLICT appropriately', async () => {
    const { handler } = buildHandler();
    const notFound = await handler({
      formulaId: 'missing',
      expression: 'x',
      expectedRevision: 0,
      requestId: 'req-nf',
    });
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.error.code).toBe('NOT_FOUND');

    const conflict = await handler({
      formulaId: 'formula-1',
      expression: 'x',
      expectedRevision: 99,
      requestId: 'req-conflict',
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('REVISION_CONFLICT');
  });
});
