import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createDraftHandler,
  CreateDraftError,
  SAMPLING_METHOD_AVAILABILITY_DRAFT_TYPE,
} from './quality.samplingMethodAvailability.createDraft.handler.js';

function makeRequest(idempotencyKey: string = randomUUID()) {
  return {
    schemaVersion: 'u21-sampling-method-availability.1' as const,
    idempotencyKey,
    businessDate: '2025-01-15',
    reason: 'Create a sampling method availability draft for review',
    payload: {
      body: {
        schemaVersion: 'quality.sampling-method-availability-draft.1' as const,
        methodRevisionId: randomUUID(),
        controlId: randomUUID(),
        expectedControlVersion: '1',
        actionCode: 'suspend' as const,
        reason: 'Suspend the sampling method pending investigation',
      },
    },
  };
}

function expectCreateDraftError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CreateDraftError);
    expect((error as CreateDraftError).code).toBe(code);
    return;
  }
  throw new Error(`Expected handler to throw ${code}`);
}

describe('quality.samplingMethodAvailability.createDraft handler', () => {
  it('creates a draft receipt and result for a valid request', () => {
    const response = createDraftHandler(makeRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.samplingMethodAvailability.createDraft');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey.length).toBeGreaterThan(0);
    expect(response.receipt.affectedObjects).toHaveLength(1);

    const affected = response.receipt.affectedObjects[0];
    expect(affected).toBeDefined();
    if (affected === undefined) {
      return;
    }
    expect(affected.objectType).toBe('domain_draft');
    expect(affected.objectId).toBe(response.result.draftId);
    expect(affected.revisionRef).toEqual({ kind: 'cas', committedVersion: response.result.draftVersion });

    expect(response.result.draftVersion).toBe('1');
    expect(response.result.draftType).toBe(SAMPLING_METHOD_AVAILABILITY_DRAFT_TYPE);
    expect(response.result.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isNaN(Date.parse(response.receipt.completedAt))).toBe(false);
  });

  it('rejects invalid businessDate and expectedControlVersion with VALIDATION_ERROR', () => {
    const invalidDate = { ...makeRequest(), businessDate: '2025-02-30' };
    expectCreateDraftError(() => createDraftHandler(invalidDate), 'VALIDATION_ERROR');

    const invalidVersion = makeRequest();
    invalidVersion.payload.body.expectedControlVersion = '0';
    expectCreateDraftError(() => createDraftHandler(invalidVersion), 'VALIDATION_ERROR');
  });

  it('replays the original receipt for the same idempotency key and payload', () => {
    const key = randomUUID();
    const request = makeRequest(key);
    const first = createDraftHandler(request);
    const second = createDraftHandler(request);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result).toEqual(first.result);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
  });

  it('rejects reuse of an idempotency key with a different payload', () => {
    const key = randomUUID();
    const request = makeRequest(key);
    createDraftHandler(request);

    const changed = { ...request, reason: 'A different top-level reason' };
    expectCreateDraftError(() => createDraftHandler(changed), 'IDEMPOTENCY_CONFLICT');
  });
});
