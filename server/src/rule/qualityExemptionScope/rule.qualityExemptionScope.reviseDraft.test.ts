import { describe, expect, it } from 'vitest';
import {
  InMemoryReviseDraftRepo,
  createReviseDraftHandler,
  type DraftRecord,
} from './rule.qualityExemptionScope.reviseDraft.handler.js';

function seedDraft(overrides: Partial<DraftRecord> = {}): DraftRecord {
  return {
    draftId: 'draft-001',
    version: 1,
    scopeCode: 'QE-SCOPE-A',
    scopeName: 'Default Scope',
    description: 'initial',
    enabled: true,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeHandler(seed: DraftRecord[] = [seedDraft()]) {
  const repo = new InMemoryReviseDraftRepo(seed);
  const fixedNow = () => new Date('2024-02-02T03:04:05.000Z');
  return { repo, handler: createReviseDraftHandler(repo, fixedNow) };
}

function validRequest(overrides: Record<string, unknown> = {}) {
  return {
    draftId: 'draft-001',
    expectedVersion: 1,
    idempotencyKey: 'idem-key-0001',
    patch: { scopeName: 'Revised Scope' },
    operator: 'tester',
    ...overrides,
  };
}

describe('rule.qualityExemptionScope.reviseDraft', () => {
  it('revises a draft on the happy path and bumps version', () => {
    const { repo, handler } = makeHandler();
    const result = handler(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.draftId).toBe('draft-001');
    expect(result.data.version).toBe(2);
    expect(result.data.idempotencyKey).toBe('idem-key-0001');
    expect(result.data.updatedAt).toBe('2024-02-02T03:04:05.000Z');
    expect(result.data.receiptId.length).toBeGreaterThan(0);
    const stored = repo.getDraft('draft-001');
    expect(stored?.scopeName).toBe('Revised Scope');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', () => {
    const { handler } = makeHandler();
    const missingKey = handler(validRequest({ idempotencyKey: 'short' }));
    expect(missingKey.ok).toBe(false);
    if (missingKey.ok) return;
    expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const badVersion = handler(validRequest({ expectedVersion: 0 }));
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) return;
    expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = handler(validRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (emptyPatch.ok) return;
    expect(emptyPatch.code).toBe('EMPTY_PATCH');

    const notObject = handler('nope');
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', () => {
    const { repo, handler } = makeHandler();
    const first = handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);
    expect(repo.getDraft('draft-001')?.version).toBe(2);
  });

  it('rejects idempotency key reuse with a different payload', () => {
    const { handler } = makeHandler();
    const first = handler(validRequest());
    expect(first.ok).toBe(true);
    const conflict = handler(validRequest({ patch: { scopeName: 'Other Name' } }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('reports DRAFT_NOT_FOUND and VERSION_CONFLICT', () => {
    const { handler } = makeHandler();
    const notFound = handler(validRequest({ draftId: 'draft-999' }));
    expect(notFound.ok).toBe(false);
    if (notFound.ok) return;
    expect(notFound.code).toBe('DRAFT_NOT_FOUND');

    const conflict = handler(validRequest({ expectedVersion: 7 }));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('VERSION_CONFLICT');
  });
});
