import { describe, expect, it } from 'vitest';

import {
  ApproveMaintenanceRequestError,
  InMemoryMoldRepository,
  SCHEMA_VERSION,
  createApproveMaintenanceRequestHandler,
  type EvidenceRef,
  type MaintenanceRequestRecord,
  type MoldRecord,
} from './mold.approveMaintenanceRequest.handler.js';

const MOLD_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const SUBJECT_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_REF = '44444444-4444-4444-8444-444444444444';
const AUTHORIZATION_POLICY_REVISION_ID = '55555555-5555-4555-8555-555555555555';
const DEPENDENCY_SNAPSHOT_ID = '66666666-6666-4666-8666-666666666666';
const MAINTENANCE_POLICY_REVISION_ID = '77777777-7777-4777-8777-777777777777';
const RECEIPT_ID = '88888888-8888-4888-8888-888888888888';

const APPROVAL_DECISION_EVIDENCE: EvidenceRef = {
  schemaRevisionId: '00000000-0000-4000-8000-0000000000a1',
  documentRevisionId: '00000000-0000-4000-8000-0000000000a2',
  digest: 'a'.repeat(64),
};

const SOURCE_CAPTURE: EvidenceRef = {
  schemaRevisionId: '00000000-0000-4000-8000-0000000000b1',
  documentRevisionId: '00000000-0000-4000-8000-0000000000b2',
  digest: 'b'.repeat(64),
};

const PLAN_APPROVAL_EVIDENCE: EvidenceRef = {
  schemaRevisionId: '00000000-0000-4000-8000-0000000000c1',
  documentRevisionId: '00000000-0000-4000-8000-0000000000c2',
  digest: 'c'.repeat(64),
};

const REQUEST_DOCUMENT: EvidenceRef = {
  schemaRevisionId: '00000000-0000-4000-8000-0000000000d1',
  documentRevisionId: '00000000-0000-4000-8000-0000000000d2',
  digest: 'd'.repeat(64),
};

interface BuildOverrides {
  idempotencyKey?: string;
  reason?: string;
  subjectId?: string;
  moldId?: string;
  moldExpectedVersion?: string;
  requestExpectedVersion?: string;
}

function buildInput(overrides: BuildOverrides = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: overrides.idempotencyKey ?? 'idem-0001',
    businessDate: '2025-01-02',
    reason: overrides.reason ?? 'approve maintenance request',
    subjectId: overrides.subjectId ?? SUBJECT_ID,
    approvalRef: APPROVAL_REF,
    authorizationPolicyRevisionId: AUTHORIZATION_POLICY_REVISION_ID,
    approvalDecisionEvidence: { ...APPROVAL_DECISION_EVIDENCE },
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: {
      mold: {
        id: overrides.moldId ?? MOLD_ID,
        expectedVersion: overrides.moldExpectedVersion ?? '3',
      },
      maintenancePolicyRevisionId: MAINTENANCE_POLICY_REVISION_ID,
      sourceCapture: { ...SOURCE_CAPTURE },
      sourceSetDigest: 'e'.repeat(64),
      sourceEvent: { namespace: 'mold', key: 'request-approval-1' },
      request: {
        id: REQUEST_ID,
        expectedVersion: overrides.requestExpectedVersion ?? '7',
      },
      requestContentDigest: 'f'.repeat(64),
      planApprovalEvidence: { ...PLAN_APPROVAL_EVIDENCE },
    },
  };
}

interface SeedOptions {
  moldVersion?: bigint;
  requestVersion?: bigint;
  moldStatus?: MoldRecord['status'];
  requestState?: MaintenanceRequestRecord['requestState'];
  moldSubjectId?: string;
}

function seedRepository(repo: InMemoryMoldRepository, options: SeedOptions = {}): void {
  repo.seedMold({
    id: MOLD_ID,
    version: options.moldVersion ?? 3n,
    status: options.moldStatus ?? 'ready',
    subjectId: options.moldSubjectId ?? SUBJECT_ID,
  });
  repo.seedRequest({
    id: REQUEST_ID,
    version: options.requestVersion ?? 7n,
    moldId: MOLD_ID,
    requestState: options.requestState ?? 'pending_approval',
    maintenanceKind: 'repair',
    plannedStartAt: '2025-01-05T08:00:00.000Z',
    plannedFinishAt: null,
    requestDocument: { ...REQUEST_DOCUMENT },
    currentApprovalBindingId: null,
  });
}

async function expectApproveError(action: () => unknown, code: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(ApproveMaintenanceRequestError);
    expect((error as ApproveMaintenanceRequestError).code).toBe(code);
    return;
  }
  throw new Error(`expected ApproveMaintenanceRequestError with code ${code}`);
}

function createFrozenClockHandler(repo: InMemoryMoldRepository) {
  return createApproveMaintenanceRequestHandler({
    repo,
    now: () => new Date('2025-01-02T03:04:05.678Z'),
    generateId: () => RECEIPT_ID,
  });
}

describe('mold.approveMaintenanceRequest handler', () => {
  it('approves the maintenance request and bumps both aggregate versions', async () => {
    const repo = new InMemoryMoldRepository();
    seedRepository(repo);
    const handler = createFrozenClockHandler(repo);

    const response = await handler.handle(buildInput());

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.status).toBe('completed');
    expect(response.receipt.receiptId).toBe(RECEIPT_ID);
    expect(response.receipt.commandCode).toBe('mold.approveMaintenanceRequest');
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.requestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(response.receipt.completedAt).toBe('2025-01-02T03:04:05.678000Z');
    expect(response.receipt.replayed).toBe(false);

    expect(response.result.kind).toBe('request_approved');
    expect(response.result.request.id).toBe(REQUEST_ID);
    expect(response.result.request.version).toBe('8');
    expect(response.result.request.requestState).toBe('approved');
    expect(response.result.request.maintenanceKind).toBe('repair');
    expect(response.result.request.currentApprovalBindingId).toBe(APPROVAL_REF);
    expect(response.result.execution).toBeNull();
    expect(response.result.mold.version).toBe('4');
    expect(response.result.mold.status).toBe('repair');
    expect(response.result.mold.technicalEligibility).toBe('unchanged');

    expect((await repo.getMold(MOLD_ID))?.version).toBe(4n);
    expect((await repo.getMold(MOLD_ID))?.status).toBe('repair');
    expect((await repo.getRequest(REQUEST_ID))?.version).toBe(8n);
    expect((await repo.getRequest(REQUEST_ID))?.requestState).toBe('approved');
  });

  it('rejects malformed requests with MOLD_INVALID_ARGUMENT', async () => {
    const repo = new InMemoryMoldRepository();
    seedRepository(repo);
    const handler = createFrozenClockHandler(repo);

    await expectApproveError(() => handler.handle(null), 'MOLD_INVALID_ARGUMENT');
    await expectApproveError(
      () => handler.handle({ ...buildInput(), reason: undefined }),
      'MOLD_INVALID_ARGUMENT',
    );
    await expectApproveError(
      () => handler.handle({ ...buildInput(), subjectId: 'not-a-uuid' }),
      'MOLD_INVALID_ARGUMENT',
    );
    await expectApproveError(
      () => handler.handle({ ...buildInput(), schemaVersion: 'u22-mold-maintenance.design.1' }),
      'MOLD_INVALID_ARGUMENT',
    );
    await expectApproveError(
      () => handler.handle({ ...buildInput(), businessDate: '2025-02-30' }),
      'MOLD_INVALID_ARGUMENT',
    );

    const base = buildInput();
    const payload = base['payload'] as Record<string, unknown>;
    await expectApproveError(
      () =>
        handler.handle({
          ...base,
          payload: { ...payload, mold: { id: MOLD_ID, expectedVersion: '0' } },
        }),
      'MOLD_INVALID_ARGUMENT',
    );
  });

  it('is idempotent for the same key and payload and conflicts on a different payload', async () => {
    const repo = new InMemoryMoldRepository();
    seedRepository(repo);
    let generatedIds = 0;
    const handler = createApproveMaintenanceRequestHandler({
      repo,
      now: () => new Date('2025-01-02T03:04:05.678Z'),
      generateId: () => {
        generatedIds += 1;
        return `99999999-9999-4999-8999-${String(generatedIds).padStart(12, '0')}`;
      },
    });

    const first = await handler.handle(buildInput());
    const second = await handler.handle(buildInput());

    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.requestDigest).toBe(first.receipt.requestDigest);
    expect(second.receipt.replayed).toBe(false);
    expect(generatedIds).toBe(1);
    expect((await repo.getMold(MOLD_ID))?.version).toBe(4n);
    expect((await repo.getRequest(REQUEST_ID))?.version).toBe(8n);

    await expectApproveError(
      () => handler.handle({ ...buildInput(), reason: 'a different approval reason' }),
      'MOLD_IDEMPOTENCY_CONFLICT',
    );
  });

  it('rejects stale expected versions with MOLD_VERSION_CONFLICT', async () => {
    const repo = new InMemoryMoldRepository();
    seedRepository(repo, { moldVersion: 5n, requestVersion: 9n });
    const handler = createFrozenClockHandler(repo);

    await expectApproveError(
      () => handler.handle(buildInput({ moldExpectedVersion: '3' })),
      'MOLD_VERSION_CONFLICT',
    );
    await expectApproveError(
      () => handler.handle(buildInput({ requestExpectedVersion: '7' })),
      'MOLD_VERSION_CONFLICT',
    );
    expect((await repo.getMold(MOLD_ID))?.version).toBe(5n);
    expect((await repo.getRequest(REQUEST_ID))?.version).toBe(9n);
  });

  it('fails when the request aggregate is missing or not awaiting approval', async () => {
    const emptyRepo = new InMemoryMoldRepository();
    const emptyHandler = createFrozenClockHandler(emptyRepo);
    await expectApproveError(() => emptyHandler.handle(buildInput()), 'MOLD_NOT_FOUND');

    const repo = new InMemoryMoldRepository();
    seedRepository(repo, { requestState: 'approved' });
    const handler = createFrozenClockHandler(repo);
    await expectApproveError(() => handler.handle(buildInput()), 'MOLD_REQUEST_STATE_CONFLICT');
  });

  it('enforces subject binding and technical eligibility', async () => {
    const subjectRepo = new InMemoryMoldRepository();
    seedRepository(subjectRepo, { moldSubjectId: '00000000-0000-4000-8000-00000000dead' });
    const subjectHandler = createFrozenClockHandler(subjectRepo);
    await expectApproveError(() => subjectHandler.handle(buildInput()), 'MOLD_SUBJECT_MISMATCH');

    const retiredRepo = new InMemoryMoldRepository();
    seedRepository(retiredRepo, { moldStatus: 'retired' });
    const retiredHandler = createFrozenClockHandler(retiredRepo);
    await expectApproveError(() => retiredHandler.handle(buildInput()), 'MOLD_TECHNICAL_INELIGIBLE');
  });
});
