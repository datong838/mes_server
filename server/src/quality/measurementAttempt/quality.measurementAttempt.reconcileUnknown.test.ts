import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryReconcileUnknownStore,
  createReconcileUnknownHandler,
  type ReconcileUnknownOutcome,
} from './quality.measurementAttempt.reconcileUnknown.handler.js';

const ATTEMPT_CONTROL_ID = '11111111-1111-4111-8111-111111111111';
const ATTEMPT_ID = '11111111-1111-4111-8111-222222222222';
const SAMPLE_PIECE_CONTROL_ID = '22222222-2222-4222-8222-222222222222';
const APPROVAL_BINDING_ID = '33333333-3333-4333-8333-333333333333';
const SOURCE_INPUT_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const OPERATOR_ID = '55555555-5555-4555-8555-555555555555';
const RECEIPT_ID = '66666666-6666-4666-8666-666666666666';
const FIXED_NOW = new Date('2024-05-01T10:20:30.123Z');

function buildRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-physical-sampling.1',
    idempotencyKey: 'idem-key-0001',
    businessDate: '2024-05-01',
    reason: 'operator reported unknown measurement state during shift handover',
    payload: {
      attemptControl: { id: ATTEMPT_CONTROL_ID, expectedVersion: '7' },
      sourceInputRevisionId: SOURCE_INPUT_REVISION_ID,
      actualStateOperatorId: OPERATOR_ID,
      originalExecutionKey: 'exec-key-0001',
      reconciliationApproval: {
        approvalBinding: { id: APPROVAL_BINDING_ID, expectedVersion: '3' },
      },
    },
  };
}

function createHarness() {
  const store = new InMemoryReconcileUnknownStore();
  store.seedAttemptControl({
    id: ATTEMPT_CONTROL_ID,
    attemptId: ATTEMPT_ID,
    samplePieceControlId: SAMPLE_PIECE_CONTROL_ID,
    version: '7',
    state: 'unknown',
    originalExecutionKey: 'exec-key-0001',
  });
  store.seedSamplePieceControl({
    id: SAMPLE_PIECE_CONTROL_ID,
    version: '12',
    state: 'pending',
  });
  store.seedApprovalBinding({
    id: APPROVAL_BINDING_ID,
    version: '3',
    commandCode: COMMAND_CODE,
  });

  const handler = createReconcileUnknownHandler({
    store,
    now: () => FIXED_NOW,
    newId: () => RECEIPT_ID,
  });

  return { store, handler };
}

function expectOk(outcome: ReconcileUnknownOutcome) {
  if (!outcome.ok) {
    throw new Error(`expected success but got ${outcome.error.code}: ${outcome.error.message}`);
  }
  return outcome.response;
}

function expectError(outcome: ReconcileUnknownOutcome) {
  if (outcome.ok) {
    throw new Error('expected failure but handler returned success');
  }
  return outcome.error;
}

describe('quality.measurementAttempt.reconcileUnknown handler', () => {
  it('reconciles an unknown attempt and emits a completed receipt', async () => {
    const { handler, store } = createHarness();

    const response = expectOk(await handler(buildRequest()));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('measurement_reconciled');
    expect(response.receipt.idempotencyKey).toBe('idem-key-0001');
    expect(response.receipt.receiptId).toBe(RECEIPT_ID);
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
    );
    expect(response.receipt.completedAt).toBe('2024-05-01T10:20:30.123000Z');

    const affected = response.receipt.affectedObjects;
    expect(affected.length).toBeGreaterThanOrEqual(2);
    expect(new Set(affected.map((item) => `${item.objectType}:${item.objectId}`)).size).toBe(
      affected.length,
    );

    const attemptObjects = affected.filter(
      (item) => item.objectType === 'quality_measurement_attempt_control',
    );
    const pieceObjects = affected.filter(
      (item) => item.objectType === 'quality_sample_piece_control',
    );
    expect(attemptObjects).toHaveLength(1);
    expect(pieceObjects.length).toBeGreaterThanOrEqual(1);
    expect(attemptObjects[0]?.objectId).toBe(ATTEMPT_CONTROL_ID);
    expect(attemptObjects[0]?.revisionRef.kind).toBe('cas');
    expect(attemptObjects[0]?.revisionRef.committedVersion).toBe('8');
    expect(pieceObjects[0]?.revisionRef.committedVersion).toBe('13');

    expect(response.result.attempt.attemptId).toBe(ATTEMPT_ID);
    expect(response.result.attempt.controlId).toBe(ATTEMPT_CONTROL_ID);
    expect(response.result.attempt.version).toBe('8');

    expect((await store.getAttemptControl(ATTEMPT_CONTROL_ID))?.version).toBe('8');
    expect((await store.getAttemptControl(ATTEMPT_CONTROL_ID))?.state).toBe('reconciled');
    expect((await store.getSamplePieceControl(SAMPLE_PIECE_CONTROL_ID))?.version).toBe('13');
    expect((await store.getApprovalBinding(APPROVAL_BINDING_ID))?.version).toBe('4');
  });

  it('rejects malformed requests with INVALID_REQUEST error codes', async () => {
    const { handler, store } = createHarness();

    const missingReason = buildRequest();
    delete missingReason.reason;
    const reasonError = expectError(await handler(missingReason));
    expect(reasonError.code).toBe('INVALID_REQUEST');
    expect(reasonError.details.field).toBe('reason');

    const badSchema = { ...buildRequest(), schemaVersion: 'u21-physical-sampling.0' };
    expect(expectError(await handler(badSchema)).details.field).toBe('schemaVersion');

    const badDate = { ...buildRequest(), businessDate: '2024-02-31' };
    expect(expectError(await handler(badDate)).details.field).toBe('businessDate');

    const badAttempt = buildRequest();
    const badAttemptPayload = badAttempt.payload as Record<string, unknown>;
    badAttemptPayload.attemptControl = { id: 'not-a-uuid', expectedVersion: '7' };
    const attemptError = expectError(await handler(badAttempt));
    expect(attemptError.code).toBe('INVALID_REQUEST');
    expect(attemptError.details.field).toBe('payload.attemptControl.id');

    const badVersion = buildRequest();
    const badVersionPayload = badVersion.payload as Record<string, unknown>;
    badVersionPayload.reconciliationApproval = {
      approvalBinding: { id: APPROVAL_BINDING_ID, expectedVersion: '0' },
    };
    const versionError = expectError(await handler(badVersion));
    expect(versionError.code).toBe('INVALID_REQUEST');
    expect(versionError.details.field).toBe(
      'payload.reconciliationApproval.approvalBinding.expectedVersion',
    );

    // no state was mutated by the rejected commands
    expect((await store.getAttemptControl(ATTEMPT_CONTROL_ID))?.version).toBe('7');
  });

  it('replays an identical retry without mutating state again', async () => {
    const { handler, store } = createHarness();

    const first = expectOk(await handler(buildRequest()));
    const second = expectOk(await handler(buildRequest()));

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.idempotencyKey).toBe(first.receipt.idempotencyKey);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.result.attempt.version).toBe('8');

    expect((await store.getAttemptControl(ATTEMPT_CONTROL_ID))?.version).toBe('8');
    expect((await store.getSamplePieceControl(SAMPLE_PIECE_CONTROL_ID))?.version).toBe('13');
  });

  it('rejects an idempotency key reused with a different payload', async () => {
    const { handler } = createHarness();

    expectOk(await handler(buildRequest()));

    const conflicting = buildRequest();
    conflicting.reason = 'a completely different reason for the same idempotency key';
    const error = expectError(await handler(conflicting));

    expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(error.details.field).toBe('idempotencyKey');
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT', async () => {
    const { handler, store } = createHarness();

    const request = buildRequest();
    const payload = request.payload as Record<string, unknown>;
    payload.attemptControl = { id: ATTEMPT_CONTROL_ID, expectedVersion: '6' };

    const error = expectError(await handler(request));

    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.details.field).toBe('payload.attemptControl.expectedVersion');
    expect((await store.getAttemptControl(ATTEMPT_CONTROL_ID))?.version).toBe('7');
  });

  it('rejects an unknown measurement attempt control with NOT_FOUND', async () => {
    const { handler } = createHarness();

    const request = buildRequest();
    const payload = request.payload as Record<string, unknown>;
    payload.attemptControl = {
      id: '99999999-9999-4999-8999-999999999999',
      expectedVersion: '1',
    };

    const error = expectError(await handler(request));

    expect(error.code).toBe('NOT_FOUND');
    expect(error.details.field).toBe('payload.attemptControl.id');
  });

  it('rejects reconciling an attempt that is no longer in the unknown state', async () => {
    const store = new InMemoryReconcileUnknownStore();
    store.seedAttemptControl({
      id: ATTEMPT_CONTROL_ID,
      attemptId: ATTEMPT_ID,
      samplePieceControlId: SAMPLE_PIECE_CONTROL_ID,
      version: '7',
      state: 'measured',
      originalExecutionKey: 'exec-key-0001',
    });
    store.seedSamplePieceControl({
      id: SAMPLE_PIECE_CONTROL_ID,
      version: '12',
      state: 'pending',
    });
    store.seedApprovalBinding({
      id: APPROVAL_BINDING_ID,
      version: '3',
      commandCode: COMMAND_CODE,
    });

    const handler = createReconcileUnknownHandler({
      store,
      now: () => FIXED_NOW,
      newId: () => RECEIPT_ID,
    });

    const error = expectError(await handler(buildRequest()));

    expect(error.code).toBe('STATE_CONFLICT');
    expect(error.details.field).toBe('payload.attemptControl.id');
    expect((await store.getAttemptControl(ATTEMPT_CONTROL_ID))?.version).toBe('7');
  });
});
