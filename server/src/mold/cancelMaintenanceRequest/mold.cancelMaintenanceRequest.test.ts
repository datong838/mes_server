import { beforeEach, describe, expect, it } from 'vitest';
import {
  MOLD_CANCEL_MAINTENANCE_REQUEST_COMMAND_CODE,
  MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION,
  cancelMaintenanceRequest,
  resetCancelMaintenanceRequestStore,
} from './mold.cancelMaintenanceRequest.handler.js';

const SUBJECT_ID = '11111111-1111-4111-8111-111111111111';
const MOLD_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';
const MAINTENANCE_POLICY_ID = '55555555-5555-4555-8555-555555555555';
const DEPENDENCY_SNAPSHOT_ID = '66666666-6666-4666-8666-666666666666';
const SCHEMA_REVISION_ID = '77777777-7777-4777-8777-777777777777';
const DOCUMENT_REVISION_ID = '88888888-8888-4888-8888-888888888888';

function evidence(seed: string): Record<string, unknown> {
  return {
    schemaRevisionId: SCHEMA_REVISION_ID,
    documentRevisionId: DOCUMENT_REVISION_ID,
    digest: seed.repeat(64),
  };
}

function makeValidRequest(): Record<string, unknown> {
  return {
    schemaVersion: MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION,
    idempotencyKey: 'cancel-maintenance-request-key-1',
    businessDate: '2025-01-15',
    reason: 'Cancel maintenance request due to changed production schedule',
    subjectId: SUBJECT_ID,
    approvalRef: null,
    authorizationPolicyRevisionId: POLICY_ID,
    approvalDecisionEvidence: evidence('a'),
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      mold: {
        id: MOLD_ID,
        expectedVersion: '7',
      },
      maintenancePolicyRevisionId: MAINTENANCE_POLICY_ID,
      sourceCapture: evidence('b'),
      sourceSetDigest: 'c'.repeat(64),
      sourceEvent: {
        namespace: 'mold',
        key: 'maintenance-request-cancel-1',
      },
      request: {
        id: REQUEST_ID,
        expectedVersion: '3',
      },
      absenceOfStartedEffectEvidence: evidence('d'),
      cancellationEvidence: evidence('e'),
    },
  };
}

beforeEach(() => {
  resetCancelMaintenanceRequestStore();
});

describe('mold.cancelMaintenanceRequest', () => {
  it('returns a completed cancellation receipt and increments versions', async () => {
    const response = await cancelMaintenanceRequest(makeValidRequest());

    expect(response.schemaVersion).toBe(MOLD_CANCEL_MAINTENANCE_REQUEST_SCHEMA_VERSION);
    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(MOLD_CANCEL_MAINTENANCE_REQUEST_COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('cancel-maintenance-request-key-1');
    expect(response.receipt.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.receipt.completedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
    );
    expect(response.receipt.replayed).toBe(false);

    expect(response.result.kind).toBe('request_cancelled');
    expect(response.result.request).toMatchObject({
      id: REQUEST_ID,
      version: '4',
      moldId: MOLD_ID,
      requestState: 'cancelled',
      maintenanceKind: 'repair',
      plannedStartAt: null,
      plannedFinishAt: null,
      currentApprovalBindingId: null,
    });
    expect(response.result.request.requestDocument).toEqual(evidence('b'));
    expect(response.result.execution).toBeNull();
    expect(response.result.mold).toMatchObject({
      id: MOLD_ID,
      version: '8',
      status: 'ready',
      technicalEligibility: 'unchanged',
      subjectId: SUBJECT_ID,
    });
  });

  it('rejects invalid input with INVALID_ARGUMENT', async () => {
    const request = makeValidRequest();
    request.reason = '';

    await expect(cancelMaintenanceRequest(request)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('returns the same receipt for an idempotent duplicate submission', async () => {
    const first = await cancelMaintenanceRequest(makeValidRequest());
    const second = await cancelMaintenanceRequest(makeValidRequest());

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.requestDigest).toBe(first.receipt.requestDigest);
    expect(second.receipt.replayed).toBe(false);
    expect(second.result.request.version).toBe(first.result.request.version);
    expect(second.result.mold.version).toBe(first.result.mold.version);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    await cancelMaintenanceRequest(makeValidRequest());

    const conflicting = makeValidRequest();
    conflicting.reason = 'A different cancellation reason';

    await expect(cancelMaintenanceRequest(conflicting)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });
});
