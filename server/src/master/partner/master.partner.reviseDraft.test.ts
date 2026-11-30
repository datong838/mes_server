import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type PartnerDraftRecord,
  type ReviseDraftRequest,
} from './master.partner.reviseDraft.handler.js';

function seedPartner(overrides: Partial<PartnerDraftRecord> = {}): PartnerDraftRecord {
  return {
    partnerId: 'p-1',
    tenantId: 't-1',
    name: 'Acme',
    code: 'ACME',
    status: 'DRAFT',
    revision: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function baseRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    tenantId: 't-1',
    partnerId: 'p-1',
    idempotencyKey: 'idem-1',
    expectedRevision: 1,
    patch: { name: 'Acme Revised' },
    ...overrides,
  };
}

function setup(seed?: PartnerDraftRecord) {
  const deps = createInMemoryDeps();
  if (seed) {
    deps.store.partners.set(`${seed.tenantId}::${seed.partnerId}`, seed);
  }
  let counter = 0;
  const handler = createReviseDraftHandler({
    ...deps,
    now: () => new Date('2024-02-01T00:00:00.000Z'),
    newId: () => `receipt-${++counter}`,
  });
  return { handler, store: deps.store };
}

describe('master.partner.reviseDraft', () => {
  it('revises a draft partner and bumps revision', async () => {
    const { handler, store } = setup(seedPartner());
    const result = await handler(baseRequest({ patch: { name: 'Acme Revised', status: 'ACTIVE' } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.resultKind).toBe('REVISED');
    expect(result.value.receiptId).toBe('receipt-1');
    expect(result.value.idempotencyKey).toBe('idem-1');
    expect(result.value.partner.name).toBe('Acme Revised');
    expect(result.value.partner.status).toBe('ACTIVE');
    expect(result.value.partner.revision).toBe(2);
    expect(result.value.partner.updatedAt).toBe('2024-02-01T00:00:00.000Z');
    expect(store.partners.get('t-1::p-1')?.revision).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const { handler } = setup(seedPartner());
    const missingKey = await handler({ ...baseRequest(), idempotencyKey: '' });
    expect(missingKey.ok).toBe(false);
    if (!missingKey.ok) expect(missingKey.error.code).toBe('INVALID_ARGUMENT');

    const badRevision = await handler({ ...baseRequest(), expectedRevision: -1 });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) expect(badRevision.error.code).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler(baseRequest({ patch: {} }));
    expect(emptyPatch.ok).toBe(false);
    if (!emptyPatch.ok) expect(emptyPatch.error.code).toBe('INVALID_ARGUMENT');

    const badStatus = await handler({ ...baseRequest(), patch: { status: 'UNKNOWN' } });
    expect(badStatus.ok).toBe(false);
    if (!badStatus.ok) expect(badStatus.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler, store } = setup(seedPartner());
    const first = await handler(baseRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handler(baseRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.resultKind).toBe('REPLAYED');
    expect(second.value.receiptId).toBe(first.value.receiptId);
    expect(second.value.partner.revision).toBe(first.value.partner.revision);
    expect(store.partners.get('t-1::p-1')?.revision).toBe(2);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const { handler } = setup(seedPartner());
    const first = await handler(baseRequest());
    expect(first.ok).toBe(true);

    const conflicting = await handler(baseRequest({ patch: { name: 'Other Name' } }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) expect(conflicting.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('rejects stale revision and missing partner', async () => {
    const { handler } = setup(seedPartner({ revision: 5 }));
    const stale = await handler(baseRequest({ expectedRevision: 1 }));
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('REVISION_CONFLICT');

    const { handler: emptyHandler } = setup();
    const missing = await emptyHandler(baseRequest());
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');
  });
});
