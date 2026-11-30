import { describe, expect, it } from 'vitest';
import {
  createInMemoryReviseDraftRepo,
  createReviseDraftHandler,
  isHandlerError,
  type ReviseDraftRequest,
  type ReviseDraftResponse,
  type ShipmentPolicyDraftRecord,
} from './rule.shipmentPolicy.reviseDraft.handler.js';

function seedDraft(): ShipmentPolicyDraftRecord {
  return {
    draftId: 'draft-1',
    version: 3,
    name: 'Standard Ground',
    carrierCode: 'SF',
    serviceLevel: 'GROUND',
    maxWeightKg: 30,
    cutoffHour: 18,
    enabled: true,
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeHandler() {
  let counter = 0;
  const repo = createInMemoryReviseDraftRepo([seedDraft()]);
  const handler = createReviseDraftHandler({
    repo,
    newId: () => `id-${++counter}`,
    now: () => new Date('2024-02-02T10:00:00.000Z'),
  });
  return { handler, repo };
}

function validRequest(): ReviseDraftRequest {
  return {
    draftId: 'draft-1',
    expectedVersion: 3,
    idempotencyKey: 'idem-1',
    operatorId: 'op-1',
    patch: { name: 'Express Ground', maxWeightKg: 50 },
  };
}

describe('rule.shipmentPolicy.reviseDraft', () => {
  it('applies a valid patch and bumps version', async () => {
    const { handler, repo } = makeHandler();
    const resp: ReviseDraftResponse = await handler(validRequest());
    expect(resp.resultKind).toBe('applied');
    expect(resp.draftId).toBe('draft-1');
    expect(resp.version).toBe(4);
    expect(resp.idempotencyKey).toBe('idem-1');
    expect(resp.receiptId).toBe('id-1');

    const stored = await repo.findDraft('draft-1');
    expect(stored).not.toBeNull();
    expect(stored?.name).toBe('Express Ground');
    expect(stored?.maxWeightKg).toBe(50);
    expect(stored?.carrierCode).toBe('SF');
    expect(stored?.updatedAt).toBe('2024-02-02T10:00:00.000Z');
  });

  it('rejects invalid arguments', async () => {
    const { handler } = makeHandler();
    const badVersion = await handler({ ...validRequest(), expectedVersion: 0 });
    expect(badVersion.resultKind).toBe('rejected');
    expect(badVersion.errorCode).toBe('INVALID_ARGUMENT');

    const badPatch = await handler({ ...validRequest(), patch: { maxWeightKg: -5 } });
    expect(badPatch.resultKind).toBe('rejected');
    expect(badPatch.errorCode).toBe('INVALID_ARGUMENT');

    const emptyPatch = await handler({ ...validRequest(), patch: {} });
    expect(emptyPatch.resultKind).toBe('rejected');
    expect(emptyPatch.errorCode).toBe('INVALID_ARGUMENT');

    const notObject = await handler(null);
    expect(notObject.resultKind).toBe('rejected');
    expect(notObject.errorCode).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with same key', async () => {
    const { handler, repo } = makeHandler();
    const first = await handler(validRequest());
    const second = await handler(validRequest());
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.version).toBe(first.version);
    expect(second.resultKind).toBe('applied');

    const stored = await repo.findDraft('draft-1');
    expect(stored?.version).toBe(4);
  });

  it('rejects version conflict and missing draft', async () => {
    const { handler } = makeHandler();
    const conflict = await handler({ ...validRequest(), expectedVersion: 2 });
    expect(conflict.resultKind).toBe('rejected');
    expect(conflict.errorCode).toBe('VERSION_CONFLICT');

    const missing = await handler({
      ...validRequest(),
      draftId: 'draft-x',
      idempotencyKey: 'idem-x',
    });
    expect(missing.resultKind).toBe('rejected');
    expect(missing.errorCode).toBe('DRAFT_NOT_FOUND');
  });

  it('narrows handler errors with generic guard', () => {
    const err = { code: 'INVALID_ARGUMENT', message: 'x' };
    expect(isHandlerError(err)).toBe(true);
    expect(isHandlerError({ draftId: 'draft-1' })).toBe(false);
    expect(isHandlerError(null)).toBe(false);
  });
});
