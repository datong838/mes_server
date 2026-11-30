import { describe, expect, it } from 'vitest';
import {
  approveDraft,
  isHandlerError,
  type ApproveDraftResponse,
  type FormulaDraftRecord,
  type FormulaRepo,
  type HandlerDeps,
  type IdempotencyStore,
} from './formula.approveDraft.handler.js';

function makeRecord(overrides: Partial<FormulaDraftRecord> = {}): FormulaDraftRecord {
  return {
    id: 'f-1',
    formulaCode: 'FORMULA-A',
    version: 3,
    status: 'draft',
    content: '{}',
    approvedBy: null,
    approvedAt: null,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(initial: FormulaDraftRecord | null): {
  deps: HandlerDeps;
  store: Map<string, ApproveDraftResponse>;
  updates: Array<{ id: string; status: string; approvedBy: string; approvedAt: string }>;
} {
  const store = new Map<string, ApproveDraftResponse>();
  const updates: Array<{ id: string; status: string; approvedBy: string; approvedAt: string }> = [];
  let current = initial;

  const repo: FormulaRepo = {
    async findById(id: string): Promise<FormulaDraftRecord | null> {
      if (current == null || current.id !== id) {
        return null;
      }
      return current;
    },
    async updateStatus(id, patch): Promise<FormulaDraftRecord> {
      if (current == null || current.id !== id) {
        throw new Error('record missing');
      }
      updates.push({
        id,
        status: patch.status,
        approvedBy: patch.approvedBy,
        approvedAt: patch.approvedAt,
      });
      current = {
        ...current,
        status: patch.status,
        approvedBy: patch.approvedBy,
        approvedAt: patch.approvedAt,
        updatedAt: patch.approvedAt,
      };
      return current;
    },
  };

  const idempotency: IdempotencyStore = {
    async get(key: string): Promise<ApproveDraftResponse | null> {
      return store.get(key) ?? null;
    },
    async set(key: string, value: ApproveDraftResponse): Promise<void> {
      store.set(key, value);
    },
  };

  const deps: HandlerDeps = {
    repo,
    idempotency,
    now: () => new Date('2024-06-01T12:00:00.000Z'),
  };

  return { deps, store, updates };
}

describe('formula.approveDraft', () => {
  it('approves a draft formula successfully', async () => {
    const { deps, updates } = makeDeps(makeRecord());
    const result = await approveDraft(deps, {
      formulaId: 'f-1',
      approverId: 'user-9',
      comment: 'looks good',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data.formulaId).toBe('f-1');
    expect(result.data.status).toBe('approved');
    expect(result.data.approvedBy).toBe('user-9');
    expect(result.data.approvedAt).toBe('2024-06-01T12:00:00.000Z');
    expect(result.data.version).toBe(3);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.status).toBe('approved');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const { deps } = makeDeps(makeRecord());

    const missingFormula = await approveDraft(deps, { approverId: 'user-9' });
    expect(missingFormula.ok).toBe(false);
    if (!missingFormula.ok) {
      expect(missingFormula.error.code).toBe('INVALID_ARGUMENT');
    }

    const missingApprover = await approveDraft(deps, { formulaId: 'f-1' });
    expect(missingApprover.ok).toBe(false);
    if (!missingApprover.ok) {
      expect(missingApprover.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await approveDraft(deps, 'nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('returns NOT_FOUND for unknown formula', async () => {
    const { deps } = makeDeps(null);
    const result = await approveDraft(deps, { formulaId: 'missing', approverId: 'user-9' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NOT_FOUND');
    }
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const { deps, updates } = makeDeps(makeRecord());
    const payload = {
      formulaId: 'f-1',
      approverId: 'user-9',
      idempotencyKey: 'idem-1',
    };

    const first = await approveDraft(deps, payload);
    const second = await approveDraft(deps, payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
    }
    expect(updates).toHaveLength(1);
  });

  it('is idempotent when the draft is already approved', async () => {
    const { deps, updates } = makeDeps(
      makeRecord({
        status: 'approved',
        approvedBy: 'user-1',
        approvedAt: '2024-05-01T00:00:00.000Z',
      }),
    );
    const result = await approveDraft(deps, { formulaId: 'f-1', approverId: 'user-9' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe('approved');
      expect(result.data.approvedBy).toBe('user-1');
    }
    expect(updates).toHaveLength(0);
  });

  it('narrows handler errors with the generic type guard', () => {
    const err = { code: 'NOT_FOUND' as const, message: 'x' };
    const value: ApproveDraftResponse | typeof err = err;
    expect(isHandlerError(value)).toBe(true);
    expect(isHandlerError({ foo: 1 })).toBe(false);
  });
});
