import { describe, expect, it } from 'vitest';
import { createProfileAdoptionCreateDraftHandler } from './simulation.profileAdoption.createDraft.handler.js';

function makeRequest() {
  return {
    schemaVersion: 'u23-simulation-governance.design.1' as const,
    idempotencyKey: 'create-draft-idempotency-key-1',
    businessDate: '2025-01-15',
    reason: 'Create a profile adoption draft for governance review',
    payload: {
      definition: {
        id: '11111111-1111-4111-8111-111111111111',
        expectedVersion: '1',
      },
      profileRevisionId: '22222222-2222-4222-8222-222222222222',
      profileContentDigest: 'a'.repeat(64),
      scope: {
        legalEntityIds: ['33333333-3333-4333-8333-333333333333'],
        siteIds: ['44444444-4444-4444-8444-444444444444'],
        purposeCode: 'simulation_governance' as const,
      },
      draftPolicyRevisionId: '55555555-5555-4555-8555-555555555555',
      sourceEvidenceRevisionIds: ['66666666-6666-4666-8666-666666666666'],
    },
  };
}

describe('simulation.profileAdoption.createDraft handler', () => {
  it('creates a draft and returns a completed receipt', async () => {
    const handler = createProfileAdoptionCreateDraftHandler();
    const response = await handler.handle(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('simulation.profileAdoption.createDraft');
    expect(response.receipt.idempotencyKey).toBe('create-draft-idempotency-key-1');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.affectedObjects).toHaveLength(1);

    const [affected] = response.receipt.affectedObjects;
    expect(affected?.objectType).toBe('domain_draft');
    expect(affected?.revisionRef).toEqual({ kind: 'cas', committedVersion: '2' });
    expect(new Date(response.receipt.completedAt).toISOString()).toBe(response.receipt.completedAt);
  });

  it('rejects invalid input with VALIDATION_ERROR', async () => {
    const handler = createProfileAdoptionCreateDraftHandler();

    await expect(handler.handle({ ...makeRequest(), reason: '' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const invalidDigest = makeRequest();
    invalidDigest.payload.profileContentDigest = 'not-a-sha256';
    await expect(handler.handle(invalidDigest)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    await expect(handler.handle({ ...makeRequest(), businessDate: '2025-02-30' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('replays a duplicate submission and rejects a conflicting reuse', async () => {
    const handler = createProfileAdoptionCreateDraftHandler();
    const request = makeRequest();

    const first = await handler.handle(request);
    const second = await handler.handle(request);

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects[0]?.objectId).toBe(first.receipt.affectedObjects[0]?.objectId);

    const conflicting = { ...makeRequest(), reason: 'A different reason for the same idempotency key' };
    await expect(handler.handle(conflicting)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });
});
