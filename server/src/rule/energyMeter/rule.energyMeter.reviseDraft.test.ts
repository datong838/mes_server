import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  createReviseDraftHandler,
  type EnergyMeterDraft,
  type HandlerDeps,
  type ReviseDraftRequest,
} from './rule.energyMeter.reviseDraft.handler.js';

function seedDraft(overrides: Partial<EnergyMeterDraft> = {}): EnergyMeterDraft {
  return {
    draftId: 'draft-1',
    name: 'Main Meter',
    meterCode: 'EM-001',
    ratedPowerKw: 100,
    enabled: true,
    revision: 1,
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(seed: EnergyMeterDraft[] = [seedDraft()]): HandlerDeps {
  const base = createInMemoryDeps(seed);
  let counter = 0;
  return {
    ...base,
    clock: { now: () => new Date('2024-06-01T12:00:00.000Z') },
    idGenerator: () => {
      counter += 1;
      return `receipt-${counter}`;
    },
  };
}

function validRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    idempotencyKey: 'idem-1',
    expectedRevision: 1,
    patch: { name: 'Renamed Meter' },
    operatorId: 'op-1',
    ...overrides,
  };
}

describe('rule.energyMeter.reviseDraft handler', () => {
  it('revises a draft on the happy path', async () => {
    const deps = makeDeps();
    const handler = createReviseDraftHandler(deps);

    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('revised');
      expect(result.data.draftId).toBe('draft-1');
      expect(result.data.revision).toBe(2);
      expect(result.data.updatedAt).toBe('2024-06-01T12:00:00.000Z');
      expect(result.data.idempotencyKey).toBe('idem-1');
      expect(result.data.receiptId).toBe('receipt-1');
    }

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.name).toBe('Renamed Meter');
    expect(stored?.revision).toBe(2);
  });

  it('returns unchanged when patch matches current values', async () => {
    const deps = makeDeps();
    const handler = createReviseDraftHandler(deps);

    const result = await handler(validRequest({ patch: { name: 'Main Meter' } }));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.resultKind).toBe('unchanged');
      expect(result.data.revision).toBe(1);
    }
  });

  it('rejects invalid arguments', async () => {
    const handler = createReviseDraftHandler(makeDeps());

    const missingDraftId = await handler({ ...validRequest(), draftId: '' });
    expect(missingDraftId.ok).toBe(false);
    if (!missingDraftId.ok) {
      expect(missingDraftId.code).toBe('INVALID_ARGUMENT');
    }

    const badRevision = await handler({ ...validRequest(), expectedRevision: -1 });
    expect(badRevision.ok).toBe(false);
    if (!badRevision.ok) {
      expect(badRevision.code).toBe('INVALID_ARGUMENT');
    }

    const badPatch = await handler({ ...validRequest(), patch: { ratedPowerKw: 0 } });
    expect(badPatch.ok).toBe(false);
    if (!badPatch.ok) {
      expect(badPatch.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('nope');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = makeDeps();
    const handler = createReviseDraftHandler(deps);

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data).toEqual(first.data);
      expect(second.data.receiptId).toBe(first.data.receiptId);
    }

    const stored = await deps.draftRepo.findById('draft-1');
    expect(stored?.revision).toBe(2);
  });

  it('reports NOT_FOUND and REVISION_CONFLICT', async () => {
    const handler = createReviseDraftHandler(makeDeps());

    const notFound = await handler(validRequest({ draftId: 'missing' }));
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.code).toBe('NOT_FOUND');
    }

    const conflict = await handler(validRequest({ expectedRevision: 99 }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe('REVISION_CONFLICT');
    }
  });
});
