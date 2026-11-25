import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  MasterMoldCreateDraftError,
  MasterMoldCreateDraftHandler,
} from './master.mold.createDraft.handler.js';

function makeRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-001',
    businessDate: '2025-01-02',
    reason: 'Create a mold master draft for verification',
    approvalRef: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    dependencySnapshotId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    payload: {
      fields: {
        siteId: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', expectedVersion: 1 },
        code: 'MOLD-001',
        itemId: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', expectedVersion: 2 },
        ownerPartnerId: { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', expectedVersion: 3 },
        cavityCount: 2,
      },
      sourceEvidenceRevisionIds: ['ffffffff-ffff-4fff-8fff-ffffffffffff'],
      policyRevisionId: '12345678-1234-4123-8123-123456789012',
    },
  };
}

function sequenceIds(ids: string[]): () => string {
  let index = 0;
  return () => {
    const id = ids[index];
    if (id === undefined) {
      throw new Error('unexpected id request');
    }
    index += 1;
    return id;
  };
}

describe('master.mold.createDraft handler', () => {
  it('creates a draft and returns a completed receipt', () => {
    const handler = new MasterMoldCreateDraftHandler({
      now: () => new Date('2025-01-02T03:04:05.000Z'),
      newId: sequenceIds([
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
      ]),
    });

    const response = handler.execute(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-001');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.completedAt).toBe('2025-01-02T03:04:05.000Z');
    expect(response.receipt.replayed).toBe(false);
    expect(response.result.changeKind).toBe('create');
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.affectedObjects).toEqual([
      { objectType: 'master.mold.draft', objectId: response.result.draftId, version: 1 },
    ]);
    expect(handler.getDraft(response.result.draftId)?.code).toBe('MOLD-001');
  });

  it('rejects an invalid cavityCount with INVALID_INPUT', () => {
    const handler = new MasterMoldCreateDraftHandler();
    const request = makeRequest();
    const payload = request.payload as { fields: { cavityCount: number } };
    payload.fields.cavityCount = 0;

    let caught: unknown;
    try {
      handler.execute(request);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MasterMoldCreateDraftError);
    if (caught instanceof MasterMoldCreateDraftError) {
      expect(caught.code).toBe('INVALID_INPUT');
      expect(caught.details?.path).toBe('$.payload.fields.cavityCount');
    }
  });

  it('replays duplicate submission with the same idempotency key', () => {
    const handler = new MasterMoldCreateDraftHandler({
      now: () => new Date('2025-01-02T03:04:05.000Z'),
      newId: sequenceIds([
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
      ]),
    });

    const first = handler.execute(makeRequest());
    const second = handler.execute(makeRequest());

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.idempotencyKey).toBe(first.receipt.idempotencyKey);
    expect(second.result).toEqual(first.result);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
  });

  it('rejects reuse of an idempotency key for a different request', () => {
    const handler = new MasterMoldCreateDraftHandler({
      now: () => new Date('2025-01-02T03:04:05.000Z'),
      newId: sequenceIds([
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
      ]),
    });

    handler.execute(makeRequest());
    const conflicting = makeRequest();
    conflicting.reason = 'different reason';

    let caught: unknown;
    try {
      handler.execute(conflicting);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MasterMoldCreateDraftError);
    if (caught instanceof MasterMoldCreateDraftError) {
      expect(caught.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('marks the draft as amend when a target is provided', () => {
    const handler = new MasterMoldCreateDraftHandler({
      now: () => new Date('2025-01-02T03:04:05.000Z'),
      newId: sequenceIds([
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
      ]),
    });
    const request = makeRequest();
    const payload = request.payload as Record<string, unknown>;
    payload.target = {
      id: 'abababab-abab-4bab-8bab-abababababab',
      expectedVersion: 1,
    };

    const response = handler.execute(request);

    expect(response.result.changeKind).toBe('amend');
    expect(response.result.draftVersion).toBe(1);
  });
});
