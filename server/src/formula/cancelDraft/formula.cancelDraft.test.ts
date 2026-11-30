import { describe, expect, it } from 'vitest';
import {
  cancelDraftService,
  createInMemoryDeps,
  formulaCancelDraftHandler,
  type FormulaRecord,
} from './formula.cancelDraft.handler.js';

function draftFormula(overrides: Partial<FormulaRecord> = {}): FormulaRecord {
  return {
    formulaId: 'f-001',
    tenantId: 't-001',
    code: 'FORMULA-A',
    name: 'Sample Formula',
    version: 3,
    status: 'DRAFT',
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

const validRequest = {
  tenantId: 't-001',
  formulaId: 'f-001',
  version: 3,
  reason: 'superseded by new draft',
  idempotencyKey: 'idem-key-1',
};

describe('formula.cancelDraft handler', () => {
  it('cancels a DRAFT formula on the happy path', async () => {
    const deps = createInMemoryDeps([draftFormula()]);
    const res = await formulaCancelDraftHandler(validRequest, deps);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const data = res.body.data as Record<string, unknown>;
    expect(data.formulaId).toBe('f-001');
    expect(data.status).toBe('CANCELLED');
    expect(data.idempotentReplay).toBe(false);

    const stored = await deps.formulaRepo.findById('t-001', 'f-001');
    expect(stored?.status).toBe('CANCELLED');
  });

  it('rejects invalid arguments with 400', async () => {
    const deps = createInMemoryDeps([draftFormula()]);

    const missingTenant = await formulaCancelDraftHandler(
      { ...validRequest, tenantId: '' },
      deps,
    );
    expect(missingTenant.status).toBe(400);
    expect(missingTenant.body.code).toBe('INVALID_ARGUMENT');

    const badVersion = await formulaCancelDraftHandler(
      { ...validRequest, version: 0 },
      deps,
    );
    expect(badVersion.status).toBe(400);
    expect(badVersion.body.code).toBe('INVALID_ARGUMENT');

    const notObject = await formulaCancelDraftHandler('nope', deps);
    expect(notObject.status).toBe(400);
    expect(notObject.body.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = createInMemoryDeps([draftFormula()]);

    const first = await formulaCancelDraftHandler(validRequest, deps);
    expect(first.status).toBe(200);
    expect((first.body.data as Record<string, unknown>).idempotentReplay).toBe(false);

    const second = await formulaCancelDraftHandler(validRequest, deps);
    expect(second.status).toBe(200);
    expect((second.body.data as Record<string, unknown>).idempotentReplay).toBe(true);
    expect((second.body.data as Record<string, unknown>).status).toBe('CANCELLED');
  });

  it('returns 409 when the formula is not in DRAFT status', async () => {
    const deps = createInMemoryDeps([draftFormula({ status: 'PUBLISHED' })]);
    const res = await formulaCancelDraftHandler(validRequest, deps);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONFLICT_STATE');
  });

  it('returns 404 when the formula does not exist', async () => {
    const deps = createInMemoryDeps([]);
    const res = await formulaCancelDraftHandler(validRequest, deps);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = createInMemoryDeps([draftFormula()]);
    const first = await formulaCancelDraftHandler(validRequest, deps);
    expect(first.status).toBe(200);

    const conflict = await formulaCancelDraftHandler(
      { ...validRequest, formulaId: 'f-999' },
      deps,
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('service layer returns typed error for version mismatch', async () => {
    const deps = createInMemoryDeps([draftFormula()]);
    const result = await cancelDraftService(
      { ...validRequest, version: 99 },
      deps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('CONFLICT_STATE');
    }
  });
});
