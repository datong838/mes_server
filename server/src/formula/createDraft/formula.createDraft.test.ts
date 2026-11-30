import { describe, expect, it } from 'vitest';
import {
  createFormulaDraft,
  InMemoryFormulaRepo,
  type Clock,
  type CreateDraftInput,
  type IdGenerator,
} from './formula.createDraft.handler.js';

function fixedClock(iso: string): Clock {
  return { now: () => new Date(iso) };
}

function seqIds(prefix: string): IdGenerator {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `${prefix}-${n}`;
    },
  };
}

function baseInput(overrides: Partial<CreateDraftInput> = {}): CreateDraftInput {
  return {
    tenantId: 'tenant-a',
    code: 'FORMULA_001',
    name: 'Gross Margin',
    expression: '(revenue - cost) / revenue',
    createdBy: 'user-1',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

describe('formula.createDraft', () => {
  it('creates a draft formula on the happy path', async () => {
    const repo = new InMemoryFormulaRepo();
    const res = await createFormulaDraft(baseInput(), {
      repo,
      clock: fixedClock('2024-01-01T00:00:00.000Z'),
      ids: seqIds('f'),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.idempotentReplay).toBe(false);
    expect(res.data.formula.id).toBe('f-1');
    expect(res.data.formula.status).toBe('draft');
    expect(res.data.formula.version).toBe(1);
    expect(res.data.formula.code).toBe('FORMULA_001');
    expect(res.data.formula.createdAt).toBe('2024-01-01T00:00:00.000Z');
    expect(res.data.formula.updatedAt).toBe('2024-01-01T00:00:00.000Z');

    const stored = await repo.findByCode('tenant-a', 'FORMULA_001');
    expect(stored).not.toBeNull();
    expect(stored?.id).toBe('f-1');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const repo = new InMemoryFormulaRepo();

    const missing = await createFormulaDraft({ tenantId: 'tenant-a' }, { repo });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('INVALID_ARGUMENT');
    expect(missing.error.details?.['fields']).toEqual(['code', 'name', 'expression', 'createdBy']);

    const badCode = await createFormulaDraft(baseInput({ code: '1bad code!' }), { repo });
    expect(badCode.ok).toBe(false);
    if (badCode.ok) return;
    expect(badCode.error.code).toBe('INVALID_ARGUMENT');
    expect(badCode.error.details?.['field']).toBe('code');

    const notObject = await createFormulaDraft('nope', { repo });
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');
  });

  it('requires an idempotency key', async () => {
    const repo = new InMemoryFormulaRepo();
    const res = await createFormulaDraft(baseInput({ idempotencyKey: '' }), { repo });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('replays the same result for a duplicate submission (idempotent)', async () => {
    const repo = new InMemoryFormulaRepo();
    const deps = { repo, clock: fixedClock('2024-02-02T10:00:00.000Z'), ids: seqIds('g') };

    const first = await createFormulaDraft(baseInput(), deps);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await createFormulaDraft(baseInput(), deps);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.idempotentReplay).toBe(true);
    expect(second.data.formula.id).toBe(first.data.formula.id);
    expect(second.data.formula.createdAt).toBe(first.data.formula.createdAt);
  });

  it('rejects a different idempotency key reusing an existing code', async () => {
    const repo = new InMemoryFormulaRepo();
    const deps = { repo, clock: fixedClock('2024-03-03T00:00:00.000Z'), ids: seqIds('h') };

    const first = await createFormulaDraft(baseInput(), deps);
    expect(first.ok).toBe(true);

    const dup = await createFormulaDraft(baseInput({ idempotencyKey: 'idem-key-0002' }), deps);
    expect(dup.ok).toBe(false);
    if (dup.ok) return;
    expect(dup.error.code).toBe('DUPLICATE_CODE');
    expect(dup.error.details?.['code']).toBe('FORMULA_001');
  });

  it('maps repo failures to INTERNAL_ERROR', async () => {
    const repo = new InMemoryFormulaRepo({ failOnInsert: true });
    const res = await createFormulaDraft(baseInput(), { repo });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INTERNAL_ERROR');
  });
});
