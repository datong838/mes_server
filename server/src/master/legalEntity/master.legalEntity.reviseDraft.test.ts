import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type HandlerDeps,
  type LegalEntityDraftRecord,
} from './master.legalEntity.reviseDraft.handler.js';

function seedEntity(deps: HandlerDeps, overrides: Partial<LegalEntityDraftRecord> = {}): LegalEntityDraftRecord {
  const record: LegalEntityDraftRecord = {
    legalEntityId: 'le-001',
    version: 1,
    name: 'Acme Holdings',
    registrationNo: 'REG-1001',
    countryCode: 'US',
    status: 'active',
    updatedAt: '2023-12-01T00:00:00.000Z',
    ...overrides,
  };
  void deps.legalEntityRepo.save(record);
  return record;
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    legalEntityId: 'le-001',
    idempotencyKey: 'idem-001',
    expectedVersion: 1,
    patch: { name: 'Acme Holdings Ltd' },
    ...overrides,
  };
}

describe('master.legalEntity.reviseDraft handler', () => {
  it('revises a draft on the happy path and bumps version', async () => {
    const deps = createInMemoryDeps();
    await seedEntity(deps);
    const handler = createReviseDraftHandler(deps);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.resultKind).toBe('revised');
    expect(result.data.legalEntityId).toBe('le-001');
    expect(result.data.version).toBe(2);
    expect(result.data.idempotencyKey).toBe('idem-001');
    expect(result.data.receiptId.length).toBeGreaterThan(0);

    const stored = await deps.legalEntityRepo.findById('le-001');
    expect(stored?.name).toBe('Acme Holdings Ltd');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = createInMemoryDeps();
    await seedEntity(deps);
    const handler = createReviseDraftHandler(deps);

    const missingKey = await handler(validRequest({ idempotencyKey: '' }));
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.code).toBe('INVALID_ARGUMENT');

    const badVersion = await handler(validRequest({ expectedVersion: 0 }));
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler(validRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.code).toBe('INVALID_ARGUMENT');

    const badCountry = await handler(validRequest({ patch: { countryCode: 'usa' } }));
    expect(badCountry.ok).toBe(false);
    if (!badCountry.ok) expect(badCountry.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('replays the same response for a duplicate idempotency key', async () => {
    const deps = createInMemoryDeps();
    await seedEntity(deps);
    const handler = createReviseDraftHandler(deps);

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.resultKind).toBe('replayed');
    expect(second.data.receiptId).toBe(first.data.receiptId);
    expect(second.data.version).toBe(first.data.version);

    const stored = await deps.legalEntityRepo.findById('le-001');
    expect(stored?.version).toBe(2);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = createInMemoryDeps();
    await seedEntity(deps);
    const handler = createReviseDraftHandler(deps);

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler(validRequest({ patch: { name: 'Other Name' } }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns NOT_FOUND for unknown entity and VERSION_CONFLICT for stale version', async () => {
    const deps = createInMemoryDeps();
    await seedEntity(deps);
    const handler = createReviseDraftHandler(deps);

    const notFound = await handler(validRequest({ legalEntityId: 'le-404' }));
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.code).toBe('NOT_FOUND');

    const stale = await handler(validRequest({ expectedVersion: 7 }));
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe('VERSION_CONFLICT');
  });
});
