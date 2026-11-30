import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type CaseDraftRecord,
  type HandlerResult,
  type ReviseDraftResponse,
} from './quality.case.reviseDraft.handler.js';

function seedCase(overrides?: Partial<CaseDraftRecord>): CaseDraftRecord {
  return {
    id: 'case-1',
    caseNo: 'QC-0001',
    title: 'Original title',
    description: 'Original description',
    status: 'draft',
    revision: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function expectOk(
  result: HandlerResult<ReviseDraftResponse>,
): ReviseDraftResponse {
  if (!result.ok) {
    throw new Error(`expected ok result, got error: ${result.error.code}`);
  }
  return result.data;
}

describe('quality.case.reviseDraft handler', () => {
  it('revises a draft and returns a receipt', async () => {
    const deps = createInMemoryDeps({ cases: [seedCase()] });
    const handler = createReviseDraftHandler(deps);

    const result = await handler({
      caseId: 'case-1',
      idempotencyKey: 'idem-1',
      title: 'Updated title',
      expectedRevision: 1,
    });

    const data = expectOk(result);
    expect(data.caseId).toBe('case-1');
    expect(data.revision).toBe(2);
    expect(data.status).toBe('revised');
    expect(data.resultKind).toBe('revised');
    expect(data.idempotencyKey).toBe('idem-1');
    expect(data.receiptId.length).toBeGreaterThan(0);

    const stored = await deps.caseRepo.findById('case-1');
    expect(stored?.title).toBe('Updated title');
    expect(stored?.description).toBe('Original description');
    expect(stored?.revision).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const deps = createInMemoryDeps({ cases: [seedCase()] });
    const handler = createReviseDraftHandler(deps);

    const missingCaseId = await handler({ idempotencyKey: 'idem-x', title: 'x' });
    expect(missingCaseId.ok).toBe(false);
    if (!missingCaseId.ok) {
      expect(missingCaseId.error.code).toBe('INVALID_ARGUMENT');
    }

    const noFields = await handler({ caseId: 'case-1', idempotencyKey: 'idem-y' });
    expect(noFields.ok).toBe(false);
    if (!noFields.ok) {
      expect(noFields.error.code).toBe('INVALID_ARGUMENT');
    }

    const badRevision = await handler({
      caseId: 'case-1',
      idempotencyKey: 'idem-z',
      title: 'x',
      expectedRevision: -1,
    });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) {
      expect(badRevision.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent on duplicate submission', async () => {
    const deps = createInMemoryDeps({ cases: [seedCase()] });
    const handler = createReviseDraftHandler(deps);

    const payload = {
      caseId: 'case-1',
      idempotencyKey: 'idem-dup',
      description: 'First revision',
    };

    const first = expectOk(await handler(payload));
    const second = expectOk(await handler(payload));

    expect(second.receiptId).toBe(first.receiptId);
    expect(second.revision).toBe(first.revision);
    expect(second.updatedAt).toBe(first.updatedAt);

    const stored = await deps.caseRepo.findById('case-1');
    expect(stored?.revision).toBe(2);
    expect(stored?.description).toBe('First revision');
  });

  it('returns NOT_FOUND for unknown case and CONFLICT on revision mismatch', async () => {
    const deps = createInMemoryDeps({ cases: [seedCase()] });
    const handler = createReviseDraftHandler(deps);

    const missing = await handler({
      caseId: 'case-404',
      idempotencyKey: 'idem-404',
      title: 'x',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
    }

    const conflict = await handler({
      caseId: 'case-1',
      idempotencyKey: 'idem-conflict',
      title: 'x',
      expectedRevision: 99,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('CONFLICT');
    }
  });
});
