import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  InMemoryProfileAdoptionDraftRepo,
  SCHEMA_VERSION,
  createProfileAdoptionCreateDraftHandler,
  fingerprintRequest,
  validateCreateDraftRequest,
} from './rule.profileAdoption.createDraft.handler.js';
import type {
  CreateDraftHandler,
  CreateDraftHandlerResult,
  CreateDraftRequest,
  ValidationIssue,
} from './rule.profileAdoption.createDraft.handler.js';

const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_REVISION_ID = '22222222-2222-4222-8222-222222222222';
const DRAFT_POLICY_REVISION_ID = '33333333-3333-4333-8333-333333333333';
const EVIDENCE_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_REF = '55555555-5555-4555-8555-555555555555';
const DEPENDENCY_SNAPSHOT_ID = '66666666-6666-4666-8666-666666666666';
const PROFILE_CONTENT_DIGEST = 'a'.repeat(64);
const COMPLETED_AT = '2025-01-16T02:03:04.000Z';
const IDEMPOTENCY_KEY = 'idem-rule-profile-adoption-001';

function makePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    definition: { id: DEFINITION_ID, expectedVersion: '1' },
    profileRevisionId: PROFILE_REVISION_ID,
    profileContentDigest: PROFILE_CONTENT_DIGEST,
    draftPolicyRevisionId: DRAFT_POLICY_REVISION_ID,
    sourceEvidenceRevisionIds: [EVIDENCE_REVISION_ID],
    ...overrides,
  };
}

function makeRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: IDEMPOTENCY_KEY,
    businessDate: '2025-01-15',
    reason: '采纳候选：切换 A 线参数模板到新 profile 修订',
    approvalRef: APPROVAL_REF,
    dependencySnapshotId: DEPENDENCY_SNAPSHOT_ID,
    payload: makePayload(),
    ...overrides,
  };
}

interface Harness {
  repo: InMemoryProfileAdoptionDraftRepo;
  handler: CreateDraftHandler;
}

function setup(definitionVersion = '1'): Harness {
  const repo = new InMemoryProfileAdoptionDraftRepo();
  repo.seedDefinition(DEFINITION_ID, definitionVersion);
  let sequence = 0;
  const handler = createProfileAdoptionCreateDraftHandler({
    repo,
    now: () => new Date(COMPLETED_AT),
    newId: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
    },
    verifyApprovalRef: (approvalRef: string) => approvalRef === APPROVAL_REF,
    verifyDependencySnapshot: (snapshotId: string) => snapshotId === DEPENDENCY_SNAPSHOT_ID,
  });
  return { repo, handler };
}

function expectSuccess(result: CreateDraftHandlerResult) {
  if (!result.ok) {
    throw new Error(`expected success but received ${result.error.code}: ${result.error.message}`);
  }
  return result;
}

function expectFailure(result: CreateDraftHandlerResult) {
  if (result.ok) {
    throw new Error('expected a failure result but the handler succeeded');
  }
  return result;
}

describe('rule.profileAdoption.createDraft', () => {
  it('creates a domain draft and returns a completed receipt (happy path)', async () => {
    const { repo, handler } = setup('1');

    const result = expectSuccess(await handler(makeRequest()));

    expect(result.status).toBe(200);
    expect(result.response.status).toBe('completed');

    const receipt = result.response.receipt;
    expect(receipt.commandCode).toBe(COMMAND_CODE);
    expect(receipt.resultKind).toBe('draft');
    expect(receipt.idempotencyKey).toBe(IDEMPOTENCY_KEY);
    expect(receipt.replayed).toBe(false);
    expect(receipt.completedAt).toBe(COMPLETED_AT);
    expect(receipt.affectedObjects).toHaveLength(1);

    const affected = receipt.affectedObjects[0];
    expect(affected?.objectType).toBe('domain_draft');
    expect(affected?.objectId).toBe('00000000-0000-4000-8000-000000000002');
    expect(affected?.revisionRef).toEqual({ kind: 'cas', committedVersion: '2' });

    expect(await repo.getDefinitionVersion(DEFINITION_ID)).toBe('2');
    expect(repo.listRecords()).toHaveLength(1);
  });

  it('rejects invalid parameters with INVALID_REQUEST / 422', async () => {
    const { handler } = setup('1');

    const cases: Array<{
      name: string;
      mutate: (request: Record<string, unknown>) => Record<string, unknown>;
      expectedPath: string;
    }> = [
      {
        name: 'missing reason',
        mutate: (request) => {
          const copy = { ...request };
          delete copy.reason;
          return copy;
        },
        expectedPath: '$.reason',
      },
      {
        name: 'wrong schemaVersion',
        mutate: (request) => ({ ...request, schemaVersion: 'u21-rule-profile-adoption.2' }),
        expectedPath: '$.schemaVersion',
      },
      {
        name: 'unknown top level property',
        mutate: (request) => ({ ...request, strayField: true }),
        expectedPath: '$.strayField',
      },
      {
        name: 'approvalRef is not a uuid',
        mutate: (request) => ({ ...request, approvalRef: 'not-a-uuid' }),
        expectedPath: '$.approvalRef',
      },
      {
        name: 'businessDate is not a calendar date',
        mutate: (request) => ({ ...request, businessDate: '2025-13-40' }),
        expectedPath: '$.businessDate',
      },
      {
        name: 'expectedVersion is not a positive BIGINT string',
        mutate: (request) => ({
          ...request,
          payload: makePayload({ definition: { id: DEFINITION_ID, expectedVersion: '0' } }),
        }),
        expectedPath: '$.payload.definition.expectedVersion',
      },
    ];

    for (const testCase of cases) {
      const failure = expectFailure(await handler(testCase.mutate(makeRequest())));
      expect(failure.status, testCase.name).toBe(422);
      expect(failure.error.code, testCase.name).toBe('INVALID_REQUEST');
      const details = failure.error.details as { issues: ValidationIssue[] };
      expect(
        details.issues.some((issue) => issue.path === testCase.expectedPath),
        `${testCase.name} should report ${testCase.expectedPath}`,
      ).toBe(true);
    }
  });

  it('replays the stored receipt for a duplicated idempotency key', async () => {
    const { repo, handler } = setup('1');

    const first = expectSuccess(await handler(makeRequest()));
    const second = expectSuccess(await handler(makeRequest()));

    expect(first.response.receipt.replayed).toBe(false);
    expect(second.response.receipt.replayed).toBe(true);
    expect(second.response.receipt.receiptId).toBe(first.response.receipt.receiptId);
    expect(second.response.receipt.completedAt).toBe(first.response.receipt.completedAt);
    expect(second.response.receipt.affectedObjects).toEqual(first.response.receipt.affectedObjects);

    expect(repo.listRecords()).toHaveLength(1);
    expect(await repo.getDefinitionVersion(DEFINITION_ID)).toBe('2');
  });

  it('collapses concurrent duplicate submissions into a single draft', async () => {
    const { repo, handler } = setup('1');

    const [a, b] = await Promise.all([handler(makeRequest()), handler(makeRequest())]);

    const first = expectSuccess(a);
    const second = expectSuccess(b);
    expect(second.response.receipt.receiptId).toBe(first.response.receipt.receiptId);
    expect(repo.listRecords()).toHaveLength(1);
  });

  it('rejects a reused idempotency key carrying a different payload', async () => {
    const { repo, handler } = setup('1');

    expectSuccess(await handler(makeRequest()));
    const failure = expectFailure(
      await handler(makeRequest({ reason: '另一个完全不同的采纳原因' })),
    );

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(repo.listRecords()).toHaveLength(1);
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT', async () => {
    const { repo, handler } = setup('5');

    const failure = expectFailure(await handler(makeRequest()));

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe('VERSION_CONFLICT');
    expect(failure.error.details).toEqual({
      definitionId: DEFINITION_ID,
      expectedVersion: '1',
      currentVersion: '5',
    });
    expect(await repo.getDefinitionVersion(DEFINITION_ID)).toBe('5');
    expect(repo.listRecords()).toHaveLength(0);
  });

  it('blocks draft creation when the shared adoption capture evidence is incomplete', async () => {
    const { repo, handler } = setup('1');

    const failure = expectFailure(
      await handler(makeRequest({ payload: makePayload({ sourceEvidenceRevisionIds: [] }) })),
    );

    expect(failure.status).toBe(409);
    expect(failure.error.code).toBe('CAPTURE_INCOMPLETE');
    expect(repo.listRecords()).toHaveLength(0);
  });

  it('returns NOT_FOUND semantics and rejects unverifiable approval references', async () => {
    const { handler } = setup('1');

    const badApproval = expectFailure(
      await handler(makeRequest({ approvalRef: '77777777-7777-4777-8777-777777777777' })),
    );
    expect(badApproval.status).toBe(403);
    expect(badApproval.error.code).toBe('APPROVAL_REF_INVALID');

    const missingDefinition = expectFailure(
      await handler(
        makeRequest({
          idempotencyKey: 'idem-missing-definition',
          payload: makePayload({ definition: { id: '88888888-8888-4888-8888-888888888888', expectedVersion: '1' } }),
        }),
      ),
    );
    expect(missingDefinition.status).toBe(404);
    expect(missingDefinition.error.code).toBe('DEFINITION_NOT_FOUND');
  });

  it('validateCreateDraftRequest accepts the canonical request and rejects stray properties', () => {
    expect(validateCreateDraftRequest(makeRequest()).ok).toBe(true);

    const stray = validateCreateDraftRequest({ ...makeRequest(), stray: 1 });
    if (stray.ok) {
      throw new Error('expected validation to fail on stray properties');
    }
    expect(stray.issues.some((issue) => issue.path === '$.stray')).toBe(true);

    expect(validateCreateDraftRequest(null).ok).toBe(false);
  });

  it('produces a stable request fingerprint regardless of property order', () => {
    const canonical = validateCreateDraftRequest(makeRequest());
    if (!canonical.ok) {
      throw new Error('canonical request must validate');
    }
    const reordered: CreateDraftRequest = {
      payload: {
        sourceEvidenceRevisionIds: [...canonical.value.payload.sourceEvidenceRevisionIds],
        draftPolicyRevisionId: canonical.value.payload.draftPolicyRevisionId,
        profileContentDigest: canonical.value.payload.profileContentDigest,
        profileRevisionId: canonical.value.payload.profileRevisionId,
        definition: {
          expectedVersion: canonical.value.payload.definition.expectedVersion,
          id: canonical.value.payload.definition.id,
        },
      },
      reason: canonical.value.reason,
      businessDate: canonical.value.businessDate,
      idempotencyKey: canonical.value.idempotencyKey,
      schemaVersion: canonical.value.schemaVersion,
      approvalRef: canonical.value.approvalRef,
      dependencySnapshotId: canonical.value.dependencySnapshotId,
    } as CreateDraftRequest;

    expect(fingerprintRequest(reordered)).toBe(fingerprintRequest(canonical.value));
  });
});
