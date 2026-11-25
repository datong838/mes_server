import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryQualityStore,
  SCHEMA_VERSION,
  createRecordStartedHandler,
  type RecordStartedRequest,
} from './quality.measurementAttempt.recordStarted.handler.js';

const ATTEMPT_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ATTEMPT_CONTROL_ID = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
const PIECE_A = 'cccccccc-1111-4111-8111-cccccccccccc';
const PIECE_B = 'dddddddd-1111-4111-8111-dddddddddddd';
const COLLECTION_ID = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee';
const SOURCE_REVISION_ID = 'ffffffff-1111-4111-8111-ffffffffffff';
const OPERATOR_ID = '11111111-2222-4222-8222-111111111111';
const NATIVE_EXECUTION_ID = '22222222-3333-4333-8333-222222222222';
const MANUAL_ASSIGNMENT_ID = '33333333-4444-4444-8444-333333333333';
const UNKNOWN_NATIVE_EXECUTION_ID = '44444444-5555-4555-8555-444444444444';
const STARTED_AT = '2025-03-04T08:30:15.123456Z';
const COMPLETED_AT = '2025-03-04T09:00:00.654321Z';

function validRequest(): RecordStartedRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-quality-measurement-start-0001',
    businessDate: '2025-03-04',
    reason: 'record measurement attempt start for physical sampling lot A',
    payload: {
      attemptControl: { id: ATTEMPT_CONTROL_ID, expectedVersion: '7' },
      sourceInputRevisionId: SOURCE_REVISION_ID,
      actualStateOperatorId: OPERATOR_ID,
      startedAt: STARTED_AT,
      startedAttemptPieceIds: [PIECE_A, PIECE_B],
      startAuthority: { kind: 'native', nativeExecutionId: NATIVE_EXECUTION_ID },
    },
  };
}

function createHarness() {
  const store = new InMemoryQualityStore();
  store.seedAttempt({
    attemptId: ATTEMPT_ID,
    controlId: ATTEMPT_CONTROL_ID,
    version: 7n,
    businessDate: '2025-03-03',
  });
  store.seedCollection({ collectionId: COLLECTION_ID, version: 3n });
  store.seedPiece({ pieceId: PIECE_A, collectionId: COLLECTION_ID, version: 1n });
  store.seedPiece({ pieceId: PIECE_B, collectionId: COLLECTION_ID, version: 5n });
  store.seedNativeExecution(NATIVE_EXECUTION_ID);
  store.seedManualAssignment(MANUAL_ASSIGNMENT_ID);

  let sequence = 0;
  const handler = createRecordStartedHandler({
    store,
    clock: () => COMPLETED_AT,
    idFactory: () => `99999999-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
  });

  return { store, handler };
}

describe('quality.measurementAttempt.recordStarted', () => {
  it('records the attempt start and returns a completed receipt', () => {
    const { handler, store } = createHarness();

    const result = handler.handle(validRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`unexpected failure: ${result.error.code}`);

    const { response } = result;
    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('measurement_start_recorded');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe(COMPLETED_AT);
    expect(response.receipt.idempotencyKey).toBe('idem-quality-measurement-start-0001');
    expect(response.result.attempt).toEqual({
      attemptId: ATTEMPT_ID,
      controlId: ATTEMPT_CONTROL_ID,
      version: '8',
    });

    const attemptObjects = response.receipt.affectedObjects.filter(
      (object) => object.objectType === 'quality_measurement_attempt_control',
    );
    expect(attemptObjects).toHaveLength(1);
    expect(attemptObjects[0]?.objectId).toBe(ATTEMPT_CONTROL_ID);
    expect(attemptObjects[0]?.revisionRef.committedVersion).toBe('8');

    const pieceObjects = response.receipt.affectedObjects.filter(
      (object) => object.objectType === 'quality_sample_piece_control',
    );
    expect(pieceObjects.map((object) => object.objectId).sort()).toEqual([PIECE_A, PIECE_B].sort());

    const collectionObjects = response.receipt.affectedObjects.filter(
      (object) => object.objectType === 'quality_sampling_collection_control',
    );
    expect(collectionObjects).toHaveLength(1);
    expect(collectionObjects[0]?.objectId).toBe(COLLECTION_ID);
    expect(collectionObjects[0]?.revisionRef.committedVersion).toBe('4');

    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.version).toBe(8n);
    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.state).toBe('STARTED');
    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.businessDate).toBe('2025-03-04');
    expect(store.getPiece(PIECE_A)?.version).toBe(2n);
    expect(store.getPiece(PIECE_B)?.version).toBe(6n);
  });

  it('rejects malformed requests with INVALID_ARGUMENT and mutates nothing', () => {
    const { handler, store } = createHarness();

    const missingPayload: Record<string, unknown> = { ...validRequest() };
    delete missingPayload.payload;

    const base = validRequest();
    const cases: Array<[string, unknown]> = [
      ['missing payload', missingPayload],
      ['unknown schemaVersion', { ...validRequest(), schemaVersion: 'u21-physical-sampling.2' }],
      
      ['non uuid piece id', { ...base, payload: { ...base.payload, startedAttemptPieceIds: ['not-a-uuid'] } }],
      ['empty piece list', { ...base, payload: { ...base.payload, startedAttemptPieceIds: [] } }],
      [
        'non bigint expectedVersion',
        {
          ...base,
          payload: { ...base.payload, attemptControl: { id: ATTEMPT_CONTROL_ID, expectedVersion: '0' } },
        },
      ],
      ['extra property', { ...validRequest(), extraProperty: true }],
    ];

    for (const [label, input] of cases) {
      const result = handler.handle(input);
      expect(result.ok, label).toBe(false);
      if (result.ok) continue;
      expect(result.error.code, label).toBe('INVALID_ARGUMENT');
    }

    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.version).toBe(7n);
    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.state).toBe('DRAFT');
  });

  it('replays the stored receipt when the same idempotency key is submitted twice', () => {
    const { handler, store } = createHarness();

    const first = handler.handle(validRequest());
    const second = handler.handle(validRequest());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('expected both submissions to succeed');

    expect(first.response.receipt.replayed).toBe(false);
    expect(second.response.receipt.replayed).toBe(true);
    expect(second.response.receipt.receiptId).toBe(first.response.receipt.receiptId);
    expect(second.response.receipt.affectedObjects).toEqual(first.response.receipt.affectedObjects);
    expect(second.response.result).toEqual(first.response.result);

    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.version).toBe(8n);
    expect(store.getPiece(PIECE_A)?.version).toBe(2n);
  });

  it('rejects reuse of an idempotency key with a different body', () => {
    const { handler, store } = createHarness();

    expect(handler.handle(validRequest()).ok).toBe(true);

    const conflicting = { ...validRequest(), reason: 'a completely different reason text' };
    const result = handler.handle(conflicting);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected idempotency conflict');
    expect(result.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(result.error.field).toBe('idempotencyKey');

    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.version).toBe(8n);
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT', () => {
    const { handler, store } = createHarness();

    const base = validRequest();
    const request = {
      ...base,
      payload: { ...base.payload, attemptControl: { id: ATTEMPT_CONTROL_ID, expectedVersion: '6' } },
    };

    const result = handler.handle(request);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected version conflict');
    expect(result.error.code).toBe('VERSION_CONFLICT');
    expect(result.error.field).toBe('payload.attemptControl.expectedVersion');

    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.version).toBe(7n);
  });

  it('rejects an unregistered start authority with AUTHORITY_REJECTED', () => {
    const { handler, store } = createHarness();

    const base = validRequest();
    const request = {
      ...base,
      payload: {
        ...base.payload,
        startAuthority: { kind: 'native', nativeExecutionId: UNKNOWN_NATIVE_EXECUTION_ID },
      },
    };

    const result = handler.handle(request);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected authority rejection');
    expect(result.error.code).toBe('AUTHORITY_REJECTED');

    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.version).toBe(7n);
    expect(store.getAttemptByControl(ATTEMPT_CONTROL_ID)?.state).toBe('DRAFT');
    expect(store.getPiece(PIECE_A)?.version).toBe(1n);
  });
});
