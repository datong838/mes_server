import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type NonconformanceRecord,
} from './quality.nonconformance.reviseDraft.handler.js';

function seedRecord(overrides: Partial<NonconformanceRecord> = {}): NonconformanceRecord {
  return {
    id: 'nc-1',
    revision: 1,
    status: 'draft',
    title: 'Original title',
    description: 'Original description',
    severity: 'minor',
    disposition: 'rework',
    updatedAt: '2023-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    nonconformanceId: 'nc-1',
    idempotencyKey: 'idem-1',
    expectedRevision: 1,
    patch: { title: 'Revised title' },
    actor: 'user-1',
    ...overrides,
  };
}

describe('quality.nonconformance.reviseDraft', () => {
  it('revises a draft nonconformance and bumps revision', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('revised');
    expect(result.value.revision).toBe(2);
    expect(result.value.nonconformanceId).toBe('nc-1');
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.receiptId.length).toBeGreaterThan(0);

    const stored = await deps.nonconformanceRepo.findById('nc-1');
    expect(stored?.title).toBe('Revised title');
    expect(stored?.revision).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const handler = createReviseDraftHandler(deps);

    const missingId = await handler(validRequest({ nonconformanceId: '' }));
    expect(missingId.ok).toBe(false);
    if (!missingId.ok) expect(missingId.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler(validRequest({ expectedRevision: -1 }));
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) expect(badRevision.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler(validRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.code).toBe('INVALID_ARGUMENT');

    const badSeverity = await handler(validRequest({ patch: { severity: 'extreme' } }));
    expect(badSeverity.ok).toBe(false);
    if (!badSeverity.ok) expect(badSeverity.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = createInMemoryDeps([seedRecord()]);
    const handler = createReviseDraftHandler(deps);

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.revision).toBe(first.value.revision);

    const stored = await deps.nonconformanceRepo.findById('nc-1');
    expect(stored?.revision).toBe(2);
  });

  it('returns REVISION_CONFLICT when expectedRevision is stale', async () => {
    const deps = createInMemoryDeps([seedRecord({ revision: 3 })]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler(validRequest({ expectedRevision: 1 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('REVISION_CONFLICT');
  });

  it('returns NOT_FOUND for unknown nonconformance', async () => {
    const deps = createInMemoryDeps([]);
    const handler = createReviseDraftHandler(deps);

    const result = await handler(validRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NOT_FOUND');
  });
});
