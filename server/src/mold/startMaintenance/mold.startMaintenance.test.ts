import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  SCHEMA_VERSION,
  createStartMaintenanceHandler,
  type StartMaintenanceResponse,
} from './mold.startMaintenance.handler.js';

const MOLD_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const SUBJECT_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_BINDING_ID = '55555555-5555-4555-8555-555555555555';
const SCHEMA_REVISION_ID = '66666666-6666-4666-8666-666666666666';
const DOCUMENT_REVISION_ID = '77777777-7777-4777-8777-777777777777';
const DEPENDENCY_SNAPSHOT_ID = '88888888-8888-4888-8888-888888888888';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

interface RequestOverrides {
  readonly idempotencyKey?: string;
  readonly moldExpectedVersion?: string;
  readonly requestId?: string;
  readonly reason?: string;
}

function buildRequest(overrides: RequestOverrides = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: overrides.idempotencyKey ?? 'idem-mold-start-0001',
    businessDate: '2025-03-04',
    reason: overrides.reason ?? 'preventive maintenance window',
    subjectId: SUBJECT_ID,
    approvalRef: APPROVAL_BINDING_ID,
    authorizationPolicyRevisionId: POLICY_REVISION_ID,
    approvalDecisionEvidence: {
      schemaRevisionId: SCHEMA_REVISION_ID,
      documentRevisionId: DOCUMENT_REVISION_ID,
      digest: sha256('approval-decision'),
    },
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      mold: { id: MOLD_ID, expectedVersion: overrides.moldExpectedVersion ?? '1' },
      maintenancePolicyRevisionId: POLICY_REVISION_ID,
      sourceCapture: {
        schemaRevisionId: SCHEMA_REVISION_ID,
        documentRevisionId: DOCUMENT_REVISION_ID,
        digest: sha256('source-capture'),
      },
      sourceSetDigest: sha256('source-set'),
      sourceEvent: { namespace: 'mold', key: 'mold.startMaintenance' },
      request: { id: overrides.requestId ?? REQUEST_ID, expectedVersion: '1' },
      planApprovalBindingId: APPROVAL_BINDING_ID,
      actualStartedAt: '2025-03-04T08:00:00Z',
      maintenanceKind: 'service',
      executionEvidence: {
        schemaRevisionId: SCHEMA_REVISION_ID,
        documentRevisionId: DOCUMENT_REVISION_ID,
        digest: sha256('execution-evidence'),
      },
    },
  };
}

describe('mold.startMaintenance', () => {
  it('starts maintenance and returns a completed receipt (happy path)', () => {
    const handle = createStartMaintenanceHandler();
    const result = handle(buildRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const response: StartMaintenanceResponse = result.value;
    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.status).toBe('completed');

    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('idem-mold-start-0001');
    expect(response.receipt.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(response.receipt.replayed).toBe(false);

    expect(response.result.kind).toBe('maintenance_started');
    expect(response.result.request.id).toBe(REQUEST_ID);
    expect(response.result.request.moldId).toBe(MOLD_ID);
    expect(response.result.request.requestState).toBe('started');
    expect(response.result.request.maintenanceKind).toBe('service');
    expect(response.result.request.version).toMatch(/^[1-9][0-9]{0,18}$/);
    expect(response.result.request.requestDocument.digest).toBe(sha256('source-capture'));
    expect(response.result.request.currentApprovalBindingId).toBe(APPROVAL_BINDING_ID);

    expect(response.result.execution.status).toBe('open');
    expect(response.result.execution.finishedAt).toBeNull();
    expect(response.result.execution.startedAt).toBe('2025-03-04T08:00:00Z');
    expect(response.result.execution.requestId).toBe(REQUEST_ID);
  });

  it('rejects invalid parameters with INVALID_REQUEST', () => {
    const handle = createStartMaintenanceHandler();

    const wrongSchemaVersion = handle({ ...buildRequest(), schemaVersion: 'u22-mold-maintenance.design.1' });
    expect(wrongSchemaVersion.ok).toBe(false);
    if (!wrongSchemaVersion.ok) {
      expect(wrongSchemaVersion.error.code).toBe('INVALID_REQUEST');
      expect(wrongSchemaVersion.error.details?.['path']).toBe('$.schemaVersion');
    }

    const badExpectedVersion = handle(buildRequest({ moldExpectedVersion: '0' }));
    expect(badExpectedVersion.ok).toBe(false);
    if (!badExpectedVersion.ok) {
      expect(badExpectedVersion.error.code).toBe('INVALID_REQUEST');
      expect(badExpectedVersion.error.details?.['path']).toBe('$.payload.mold.expectedVersion');
    }

    const notAnObject = handle('not-an-object');
    expect(notAnObject.ok).toBe(false);
    if (!notAnObject.ok) {
      expect(notAnObject.error.code).toBe('INVALID_REQUEST');
      expect(notAnObject.error.details?.['path']).toBe('$');
    }
  });

  it('is idempotent: a duplicate submission returns the original receipt', () => {
    const handle = createStartMaintenanceHandler();

    const first = handle(buildRequest());
    const second = handle(buildRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(second.value.receipt.receiptId).toBe(first.value.receipt.receiptId);
    expect(second.value.receipt.completedAt).toBe(first.value.receipt.completedAt);
    expect(second.value.receipt.requestDigest).toBe(first.value.receipt.requestDigest);
    expect(second.value.receipt.replayed).toBe(false);
    expect(second.value.result.execution.id).toBe(first.value.result.execution.id);
    expect(second.value).toEqual(first.value);
  });

  it('rejects reuse of an idempotencyKey with a different payload', () => {
    const handle = createStartMaintenanceHandler();

    const first = handle(buildRequest());
    expect(first.ok).toBe(true);

    const conflicting = handle(buildRequest({ reason: 'a completely different reason' }));
    expect(conflicting.ok).toBe(false);
    if (!conflicting.ok) {
      expect(conflicting.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(conflicting.error.details?.['idempotencyKey']).toBe('idem-mold-start-0001');
    }
  });

  it('guards optimistic concurrency and concurrent maintenance', () => {
    const handle = createStartMaintenanceHandler();

    const first = handle(buildRequest());
    expect(first.ok).toBe(true);

    const staleVersion = handle(
      buildRequest({ idempotencyKey: 'idem-mold-start-0002', moldExpectedVersion: '2' }),
    );
    expect(staleVersion.ok).toBe(false);
    if (!staleVersion.ok) {
      expect(staleVersion.error.code).toBe('VERSION_CONFLICT');
    }

    const alreadyInMaintenance = handle(
      buildRequest({
        idempotencyKey: 'idem-mold-start-0003',
        requestId: '99999999-9999-4999-8999-999999999999',
      }),
    );
    expect(alreadyInMaintenance.ok).toBe(false);
    if (!alreadyInMaintenance.ok) {
      expect(alreadyInMaintenance.error.code).toBe('MOLD_IN_MAINTENANCE');
      expect(alreadyInMaintenance.error.details?.['moldId']).toBe(MOLD_ID);
    }
  });
});
