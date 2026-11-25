import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryMoldRepository,
  InMemoryReceiptStore,
  MoldCommandError,
  SCHEMA_VERSION,
  handleCreateMaintenanceRequest,
  type CreateMaintenanceRequestResponse,
  type HandlerDeps,
  type MoldRecord,
} from './mold.createMaintenanceRequest.handler.js';

const MOLD_ID = '11111111-1111-4111-8111-111111111111';
const SUBJECT_ID = '22222222-2222-4222-8222-222222222222';
const POLICY_REVISION_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_REF = '44444444-4444-4444-8444-444444444444';
const SCHEMA_REVISION_ID = '55555555-5555-4555-8555-555555555555';
const DOCUMENT_REVISION_ID = '66666666-6666-4666-8666-666666666666';
const DEPENDENCY_SNAPSHOT_ID = '77777777-7777-4777-8777-777777777777';
const DIGEST = 'a'.repeat(64);
const COMPLETED_AT = '2024-05-01T08:30:00.000Z';

const MOLD: MoldRecord = {
  id: MOLD_ID,
  version: '1',
  status: 'ready',
  subjectId: SUBJECT_ID,
};

interface TestContext {
  readonly deps: HandlerDeps;
  readonly receipts: InMemoryReceiptStore;
}

function buildContext(): TestContext {
  const receipts = new InMemoryReceiptStore();
  const deps: HandlerDeps = {
    molds: new InMemoryMoldRepository([MOLD]),
    receipts,
    clock: () => new Date(COMPLETED_AT),
  };
  return { deps, receipts };
}

function buildRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'mold-maintenance-idem-0001',
    businessDate: '2024-05-01',
    reason: 'Scheduled repair after 5000 stamping cycles',
    subjectId: SUBJECT_ID,
    approvalRef: APPROVAL_REF,
    authorizationPolicyRevisionId: POLICY_REVISION_ID,
    approvalDecisionEvidence: {
      schemaRevisionId: SCHEMA_REVISION_ID,
      documentRevisionId: DOCUMENT_REVISION_ID,
      digest: DIGEST,
    },
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      mold: { id: MOLD_ID, expectedVersion: '1' },
      maintenancePolicyRevisionId: POLICY_REVISION_ID,
      sourceCapture: {
        schemaRevisionId: SCHEMA_REVISION_ID,
        documentRevisionId: DOCUMENT_REVISION_ID,
        digest: DIGEST,
      },
      sourceSetDigest: DIGEST,
      sourceEvent: { namespace: 'mold.telemetry', key: 'cycle-count-5000' },
      body: {
        maintenanceKind: 'repair',
        kindDefinition: {
          schemaRevisionId: SCHEMA_REVISION_ID,
          documentRevisionId: DOCUMENT_REVISION_ID,
          digest: DIGEST,
        },
        plannedStartAt: '2024-05-02T08:00:00Z',
        plannedFinishAt: '2024-05-02T12:00:00Z',
      },
    },
    ...overrides,
  };
}

async function captureError(promise: Promise<unknown>): Promise<MoldCommandError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MoldCommandError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the handler to reject, but it resolved');
}

function expectCompletedResponse(response: CreateMaintenanceRequestResponse): void {
  expect(response.schemaVersion).toBe(SCHEMA_VERSION);
  expect(response.status).toBe('completed');
  expect(response.receipt.commandCode).toBe(COMMAND_CODE);
  expect(response.receipt.requestDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(response.receipt.completedAt).toMatch(
    /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/,
  );
  expect(response.receipt.replayed).toBe(false);
  expect(response.receipt.receiptId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
}

describe('mold.createMaintenanceRequest handler', () => {
  it('creates a draft maintenance request and returns a completed receipt', async () => {
    const { deps, receipts } = buildContext();

    const response = await handleCreateMaintenanceRequest(buildRequest(), deps);

    expectCompletedResponse(response);
    expect(response.receipt.idempotencyKey).toBe('mold-maintenance-idem-0001');
    expect(response.receipt.completedAt).toBe('2024-05-01T08:30:00.000000Z');

    expect(response.result.kind).toBe('request_created');
    expect(response.result.execution).toBeNull();
    expect(response.result.request.requestState).toBe('draft');
    expect(response.result.request.version).toBe('1');
    expect(response.result.request.moldId).toBe(MOLD_ID);
    expect(response.result.request.maintenanceKind).toBe('repair');
    expect(response.result.request.plannedStartAt).toBe('2024-05-02T08:00:00Z');
    expect(response.result.request.plannedFinishAt).toBe('2024-05-02T12:00:00Z');
    expect(response.result.request.currentApprovalBindingId).toBe(APPROVAL_REF);
    expect(response.result.request.requestDocument.digest).toMatch(/^[0-9a-f]{64}$/);

    expect(response.result.mold.id).toBe(MOLD_ID);
    expect(response.result.mold.version).toBe('1');
    expect(response.result.mold.status).toBe('ready');
    expect(response.result.mold.technicalEligibility).toBe('unchanged');
    expect(response.result.mold.subjectId).toBe(SUBJECT_ID);

    expect(receipts.size).toBe(1);
  });

  it('produces a deterministic receipt for the same frozen input', async () => {
    const first = await handleCreateMaintenanceRequest(buildRequest(), buildContext().deps);
    const second = await handleCreateMaintenanceRequest(buildRequest(), buildContext().deps);

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.requestDigest).toBe(first.receipt.requestDigest);
    expect(second.result.request.id).toBe(first.result.request.id);
  });

  it('rejects malformed input with E_INVALID_ARGUMENT', async () => {
    const { deps, receipts } = buildContext();

    const invalidSchemaVersion = await captureError(
      handleCreateMaintenanceRequest({ ...buildRequest(), schemaVersion: 'v0' }, deps),
    );
    expect(invalidSchemaVersion.code).toBe('E_INVALID_ARGUMENT');
    expect(invalidSchemaVersion.httpStatus).toBe(400);
    expect(invalidSchemaVersion.details['path']).toBe('request.schemaVersion');

    const emptyReason = await captureError(
      handleCreateMaintenanceRequest({ ...buildRequest(), reason: '' }, deps),
    );
    expect(emptyReason.code).toBe('E_INVALID_ARGUMENT');
    expect(emptyReason.details['path']).toBe('request.reason');

    const badUuid = await captureError(
      handleCreateMaintenanceRequest({ ...buildRequest(), subjectId: 'not-a-uuid' }, deps),
    );
    expect(badUuid.code).toBe('E_INVALID_ARGUMENT');
    expect(badUuid.details['path']).toBe('request.subjectId');

    const base = buildRequest();
    const badPayload = {
      ...base,
      payload: {
        ...(base['payload'] as Record<string, unknown>),
        body: {
          maintenanceKind: 'inspection',
          kindDefinition: {
            schemaRevisionId: SCHEMA_REVISION_ID,
            documentRevisionId: DOCUMENT_REVISION_ID,
            digest: DIGEST,
          },
          plannedStartAt: null,
          plannedFinishAt: null,
        },
      },
    };
    const badKind = await captureError(handleCreateMaintenanceRequest(badPayload, deps));
    expect(badKind.code).toBe('E_INVALID_ARGUMENT');
    expect(badKind.details['path']).toBe('request.payload.body.maintenanceKind');

    const notAnObject = await captureError(handleCreateMaintenanceRequest('nope', deps));
    expect(notAnObject.code).toBe('E_INVALID_ARGUMENT');

    expect(receipts.size).toBe(0);
  });

  it('replays the stored receipt for a duplicate idempotency key', async () => {
    const { deps, receipts } = buildContext();

    const first = await handleCreateMaintenanceRequest(buildRequest(), deps);
    const second = await handleCreateMaintenanceRequest(buildRequest(), deps);

    expect(second).toEqual(first);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.replayed).toBe(false);
    expect(receipts.size).toBe(1);
  });

  it('rejects a reused idempotency key that carries a different payload', async () => {
    const { deps, receipts } = buildContext();

    await handleCreateMaintenanceRequest(buildRequest(), deps);

    const conflict = await captureError(
      handleCreateMaintenanceRequest(
        { ...buildRequest(), reason: 'A completely different reason string' },
        deps,
      ),
    );

    expect(conflict.code).toBe('E_IDEMPOTENCY_CONFLICT');
    expect(conflict.httpStatus).toBe(409);
    expect(conflict.details['idempotencyKey']).toBe('mold-maintenance-idem-0001');
    expect(receipts.size).toBe(1);
  });

  it('reports missing molds and stale versions with dedicated error codes', async () => {
    const { deps } = buildContext();

    const base = buildRequest();
    const stalePayload = {
      ...base,
      payload: {
        ...(base['payload'] as Record<string, unknown>),
        mold: { id: MOLD_ID, expectedVersion: '2' },
      },
    };
    const versionConflict = await captureError(handleCreateMaintenanceRequest(stalePayload, deps));
    expect(versionConflict.code).toBe('E_VERSION_CONFLICT');
    expect(versionConflict.httpStatus).toBe(409);
    expect(versionConflict.details['actualVersion']).toBe('1');

    const missingPayload = {
      ...base,
      idempotencyKey: 'mold-maintenance-idem-0002',
      payload: {
        ...(base['payload'] as Record<string, unknown>),
        mold: { id: '99999999-9999-4999-8999-999999999999', expectedVersion: '1' },
      },
    };
    const missingMold = await captureError(handleCreateMaintenanceRequest(missingPayload, deps));
    expect(missingMold.code).toBe('E_MOLD_NOT_FOUND');
    expect(missingMold.httpStatus).toBe(404);
  });
});
