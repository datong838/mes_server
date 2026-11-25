import { describe, expect, it } from 'vitest';
import {
  QualityPlanCreateDraftError,
  createQualityPlanCreateDraftHandler,
  type CreateDraftCommand,
} from './quality.plan.createDraft.handler.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validCommand(): CreateDraftCommand {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-quality-plan-001',
    businessDate: '2025-01-15',
    reason: 'Annual quality standard revision',
    approvalRef: '11111111-1111-4111-8111-111111111111',
    dependencySnapshotId: '22222222-2222-4222-8222-222222222222',
    payload: {
      specRevision: { id: '33333333-3333-4333-8333-333333333333', expectedVersion: 7 },
      operationType: { id: '44444444-4444-4444-8444-444444444444', expectedVersion: 2 },
      standards: [
        {
          clientLineKey: 'line-001',
          characteristic: { id: '55555555-5555-4555-8555-555555555555', expectedVersion: 3 },
          valueKind: 'numeric',
          uom: { id: '66666666-6666-4666-8666-666666666666', expectedVersion: 1 },
          lowerLimit: '-1.250000',
          upperLimit: '10.500000',
          sampleSize: 5,
        },
      ],
    },
  };
}

function captureError(fn: () => unknown): QualityPlanCreateDraftError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(QualityPlanCreateDraftError);
    return error as QualityPlanCreateDraftError;
  }
  throw new Error('Expected function to throw QualityPlanCreateDraftError');
}

describe('quality.plan.createDraft handler', () => {
  it('creates a draft and returns a completed receipt', () => {
    const handler = createQualityPlanCreateDraftHandler();
    const response = handler(validCommand());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('quality.plan.createDraft');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.affectedObjects).toHaveLength(1);
    expect(response.receipt.affectedObjects[0]?.objectType).toBe('quality.plan');
    expect(response.receipt.receiptId).toMatch(UUID_PATTERN);
    expect(response.result.draftId).toMatch(UUID_PATTERN);
    expect(response.result.draftVersion).toBe(1);
    expect(response.result.state).toBe('draft');
  });

  it('rejects invalid command parameters with a validation error code', () => {
    const handler = createQualityPlanCreateDraftHandler();

    const emptyKeyError = captureError(() => handler({ ...validCommand(), idempotencyKey: '' }));
    expect(emptyKeyError.code).toBe('VALIDATION_ERROR');

    const emptyStandardsError = captureError(() => {
      const command = validCommand();
      return handler({ ...command, payload: { ...command.payload, standards: [] } });
    });
    expect(emptyStandardsError.code).toBe('VALIDATION_ERROR');
  });

  it('replays duplicate submissions with the same idempotency key', () => {
    const handler = createQualityPlanCreateDraftHandler();
    const command = validCommand();

    const first = handler(command);
    const second = handler(command);

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(first.result.draftVersion);
  });

  it('rejects reuse of an idempotency key for a different command', () => {
    const handler = createQualityPlanCreateDraftHandler();
    handler(validCommand());

    const conflictError = captureError(() => handler({ ...validCommand(), reason: 'Different reason' }));
    expect(conflictError.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
