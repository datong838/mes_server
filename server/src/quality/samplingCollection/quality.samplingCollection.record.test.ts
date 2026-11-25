import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  CommandError,
  RESULT_KIND,
  SCHEMA_VERSION,
  createInMemoryRepo,
  createRecordHandler,
  toErrorCode,
  type RecordRequest,
  type RecordResponse,
} from './quality.samplingCollection.record.handler.js';

const IDS = {
  inspection: '11111111-1111-4111-8111-111111111111',
  planRevision: '22222222-2222-4222-8222-222222222222',
  sourceInputRevision: '33333333-3333-4333-8333-333333333333',
  collector: '44444444-4444-4444-8444-444444444444',
  criterion: '55555555-5555-4555-8555-555555555555',
  method: '66666666-6666-4666-8666-666666666666',
  handling: '77777777-7777-4777-8777-777777777777',
} as const;

function validRequest(): RecordRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-01',
    reason: 'physical sampling collection recorded',
    payload: {
      inspection: { id: IDS.inspection, expectedVersion: '41' },
      planRevisionId: IDS.planRevision,
      sourceInputRevisionId: IDS.sourceInputRevision,
      sourceSystem: 'mes-mobile',
      sourceKey: 'collect-0001',
      collectedAt: '2024-05-01T08:15:30.123456Z',
      actualCollectorId: IDS.collector,
      requirements: [
        {
          criterionSourceId: IDS.criterion,
          methodBindingId: IDS.method,
          samplePieceKeys: ['piece-1', 'piece-2'],
        },
      ],
      pieces: [
        {
          clientPieceKey: 'piece-1',
          sampleCode: 'S-001',
          collectedAt: '2024-05-01T08:15:30.123456Z',
          collectedById: IDS.collector,
          handlingPolicyRevisionId: IDS.handling,
        },
        {
          clientPieceKey: 'piece-2',
          sampleCode: 'S-002',
          collectedAt: '2024-05-01T08:16:02.654321Z',
          collectedById: IDS.collector,
          handlingPolicyRevisionId: IDS.handling,
        },
      ],
    },
  };
}

function makeHandler(): (raw: unknown) => RecordResponse {
  let sequence = 0;
  return createRecordHandler({
    repo: createInMemoryRepo(),
    now: () => new Date('2024-05-01T09:00:00.123Z'),
    newId: () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`,
  });
}

function captureError(fn: () => unknown): CommandError {
  try {
    fn();
  } catch (error) {
    if (error instanceof CommandError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to throw a CommandError');
}

describe('quality.samplingCollection.record handler', () => {
  it('records a sampling collection and returns a completed receipt', () => {
    const handler = makeHandler();
    const response = handler(validRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe(RESULT_KIND);
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-01T09:00:00.123000Z');
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(response.receipt.receiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const collectionControls = response.receipt.affectedObjects.filter(
      (item) => item.objectType === 'quality_sampling_collection_control',
    );
    expect(collectionControls).toHaveLength(1);
    expect(collectionControls[0]?.objectId).toBe(response.result.collection.controlId);
    expect(collectionControls[0]?.revisionRef.committedVersion).toBe('42');

    const pieceControls = response.receipt.affectedObjects.filter(
      (item) => item.objectType === 'quality_sample_piece_control',
    );
    expect(pieceControls).toHaveLength(2);
    expect(pieceControls.every((item) => item.revisionRef.kind === 'cas')).toBe(true);

    const distinct = new Set(response.receipt.affectedObjects.map((item) => JSON.stringify(item)));
    expect(distinct.size).toBe(response.receipt.affectedObjects.length);

    expect(response.result.collection.version).toBe('1');
    expect(response.result.collection.status).toBe('active');
    expect(response.result.originInputRevisionId).toBe(IDS.sourceInputRevision);
  });

  it('rejects malformed requests with explicit error codes and paths', () => {
    const handler = makeHandler();

    const notAnObject = captureError(() => handler(null));
    expect(notAnObject.code).toBe('INVALID_REQUEST');
    expect(toErrorCode(notAnObject)).toBe('INVALID_REQUEST');

    const badSchemaVersion = captureError(() => handler({ ...validRequest(), schemaVersion: 'u20-old.1' }));
    expect(badSchemaVersion.code).toBe('VALIDATION_FAILED');
    expect(badSchemaVersion.details['path']).toBe('schemaVersion');

    const unknownProperty = captureError(() => handler({ ...validRequest(), surprise: true }));
    expect(unknownProperty.code).toBe('VALIDATION_FAILED');
    expect(unknownProperty.details['path']).toBe('request.surprise');

    const badBusinessDate = captureError(() => handler({ ...validRequest(), businessDate: '2024-02-30' }));
    expect(badBusinessDate.code).toBe('VALIDATION_FAILED');
    expect(badBusinessDate.details['path']).toBe('request.businessDate');

    const emptyReason = captureError(() => handler({ ...validRequest(), reason: '' }));
    expect(emptyReason.code).toBe('VALIDATION_FAILED');
    expect(emptyReason.details['path']).toBe('request.reason');

    const badInspectionId = captureError(() => {
      const request = validRequest();
      request.payload.inspection.id = 'not-a-uuid';
      return handler(request);
    });
    expect(badInspectionId.code).toBe('VALIDATION_FAILED');
    expect(badInspectionId.details['path']).toBe('request.payload.inspection.id');

    const zeroVersion = captureError(() => {
      const request = validRequest();
      request.payload.inspection.expectedVersion = '0';
      return handler(request);
    });
    expect(zeroVersion.code).toBe('VALIDATION_FAILED');
    expect(zeroVersion.details['path']).toBe('request.payload.inspection.expectedVersion');

    const emptyPieces = captureError(() => {
      const request = validRequest();
      request.payload.pieces = [];
      return handler(request);
    });
    expect(emptyPieces.code).toBe('VALIDATION_FAILED');
    expect(emptyPieces.details['path']).toBe('request.payload.pieces');

    const duplicatePiece = captureError(() => {
      const request = validRequest();
      const first = request.payload.pieces[0]!;
      request.payload.pieces = [first, { ...first }];
      return handler(request);
    });
    expect(duplicatePiece.code).toBe('VALIDATION_FAILED');
    expect(String(duplicatePiece.details['path'])).toBe('request.payload.pieces[1].clientPieceKey');
  });

  it('replays the stored receipt for a repeated idempotency key', () => {
    const handler = makeHandler();
    const request = validRequest();

    const first = handler(structuredClone(request));
    const second = handler(structuredClone(request));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);

    const third = handler({ ...validRequest(), idempotencyKey: 'idem-0002' });
    expect(third.receipt.replayed).toBe(false);
    expect(third.receipt.receiptId).not.toBe(first.receipt.receiptId);
  });

  it('rejects reuse of an idempotency key with a different payload', () => {
    const handler = makeHandler();
    handler(validRequest());

    const conflict = captureError(() =>
      handler({ ...validRequest(), reason: 'a completely different reason' }),
    );
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.details['idempotencyKey']).toBe('idem-0001');
    expect(toErrorCode(conflict)).toBe('IDEMPOTENCY_CONFLICT');
  });
});
